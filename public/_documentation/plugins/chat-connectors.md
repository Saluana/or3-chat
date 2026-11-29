# Chat connectors

Chat connectors let a static OR3 browser connect directly to a configured MCP
Streamable HTTP service. They are an OR3 Chat feature. The declaration and
dispatch contracts for portable plugins live in the
[Connections reference](/documentation/plugins/connections).

## Transport and custody

The client opens a bounded session for each check or invocation. It negotiates
MCP 2025-06-18, sends the initialized notification, and uses the same URL
for discovery and calls. Responses can be JSON or POST SSE. The client
answers server pings during the stream and uses individual JSON-RPC messages.
Later protocol versions can require SSE resumption, which this client does
not implement.
The client follows paginated discovery and makes a best-effort session DELETE.
Each operation has an eight-second deadline. A session HTTP 404 can restart
discovery once within that deadline. Tool calls are dispatched once. The service must allow the chat site's origin, allow the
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

A bearer key is held only in the current tab's memory and sent only in the
Authorization header to the configured URL. Only a successful check retains a
key. Connector results project only answer text and the validated source.
Discovery checks for echoes of both the submitted and retained tab keys,
including during anonymous checks. Discovery and replies check raw and saved
fields for literal, form-encoded and nested URL-encoded echoes. Fields that
still have decodable escapes at the decoding limit are withheld. Replies also
check the normalized source URL. Raw responses and
remote error bodies are not exposed to the model, saved in chat or logged.
Use a service you trust with the key and chat-supplied arguments. OR3 admits only
actions declaring `annotations.readOnlyHint: true` with a usable object input
schema. The service must enforce that its advertised reads are safe. Authenticated
Cloud disables this browser feature and rejects browser connector tools at
foreground and background admission. Cloud vault custody and OAuth are future
work.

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
  `actions: { name, label, toolName }[]`. Use `label` for people, `name` for the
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
- `await setSelectedActions(id, names, revision?)` replaces the approved set with discovered
  action names. Approving an action does not grant it to any chat.
- `reconnect(id, { key?, revision? }?)` runs the same check and restores access on
  success. `await disconnect(id, revision?)` clears this tab's key, aborts
  ongoing work and revokes chat grants while retaining dashboard settings.
  `await removeConnector(id, revision?)` also removes the definition.
  An edit based on stale settings rejects with a displayable error.

| Status | Meaning |
| --- | --- |
| `untested` | Check the web address to get started. |
| `ready` | Check succeeded. Choose what people can use. |
| `needs-key` | Enter your key to reconnect. A readable 401/403 reports this outcome. Reloading a previously verified keyed connector also requires its key. |
| `temporary-failure` | Could not reach the connector right now. Fetch errors, blocked browser requests, timeouts, empty or malformed replies and unrecognized HTTP failures retain the last confirmed compatibility. |
| `incompatible` | Positive incompatibility evidence includes HTTP 404/405 or a non-MCP content type on initialization, an unsupported protocol version, an unavailable initialize method, a valid capabilities object without tools or discovery with no usable read actions. This state filters the row out of the picker. A successful check or address change clears it. |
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

The grant must be explicitly true. It is independent of `enabled`, the master
tools setting. Neither dashboard defaults nor the legacy picker enable connectors.
The registry checks the grant when advertising actions and again during execution.
The registry applies project tool policy. The handler rechecks the current
connector, approved action and chat authority before each discovery request
and before dispatch. It lists the selected action again in the invocation
session. Each browser provider request in the turn, including a retry, drops
any connector action that has lost its grant or matching registration. If the
OR3 proxy receives a credit refusal for a request with connector actions, it
returns that refusal to the browser. If the read hint or approved definition
changes, test the connector again in Connectors before using it in chat.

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
supply text via `structuredContent.text` or MCP text content blocks. For the
source it supplies `structuredContent.source`. OR3 accepts one absolute HTTPS
URL without embedded credentials. It limits the title, excerpt and answer so
the saved result fits the card limit. An invalid or absent source leaves the
answer readable.

Use `isConnectorToolName(name)` and `readConnectorResult(value)` from
`~/utils/connectors/connector-result`. OR3 registers one host card
(`app/plugins/connectors-ui.client.ts`) under `CONNECTOR_TOOL_PREFIX` with
`placement: 'end'` and `chrome: 'none'`. `resolveToolCard` uses that host binding
for any connector action name without its own binding, so saved replies keep their
card after the connector is removed. A completed call's `card.result` is usually a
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

## Where people see connectors

- **Dashboard → Connectors** lists each connector with its state (green ready,
  amber attention, red unavailable), last use and a **Test** button, plus key
  entry, **Reconnect**, **Disconnect** and **Remove**. **Advanced → Add a custom
  connector** takes a name, web address and optional session key, tests it, then
  asks what people can use in chat.
- **Chat settings → Plugins & Connectors** lists each usable connector once with
  **Use <name> in this chat**. Connection fixes (key entry, reconnect, try again)
  appear under the row. **Use plugins in this chat** sits in the Plugins section
  and does not affect connectors.
- Beside the composer, **<name> needs your key again.** has one **Enter key**
  button (accessible name **Enter key for <name>**). It opens Plugins & Connectors
  and focuses that connector's key field, where the key can be entered or the
  connector turned off for this chat.
- On a model without tool support, the composer warns when this chat has
  plugins or connectors selected, using the same per-chat selection that send
  preparation advertises.

## Fixture

Run `bun tests/e2e/fixtures/connectors-mcp.ts`. The default address is
`http://127.0.0.1:3176/mcp` and the allowed app origin defaults to
`http://127.0.0.1:3000`. Set `CONNECTORS_FIXTURE_ORIGIN` to the exact app origin,
`CONNECTORS_FIXTURE_PORT` for another port, and `CONNECTORS_FIXTURE_KEY` to
require a test bearer key. `CONNECTORS_FIXTURE_MODE=incompatible` returns HTML.
`CONNECTORS_FIXTURE_MODE=outage` returns 503 and `locked` returns 423. Use
`ping`, `expire-list`, or `expire-call` to exercise SSE pings and session expiry.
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
