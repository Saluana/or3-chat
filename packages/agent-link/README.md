# @or3/agent-link

After the code appears, the original tab can resume a lost connection for five minutes. The Mac checks the original handshake identifier, authenticated device key and site before returning the pending decision. The browser checks the Mac key. No code or key is passed through the offer server.

The host enforces `unlockMinutes` independently for each device. A change from a PIN to a passkey requires PIN verification, a host decision (`replace_pin`) and passkey registration on that device. The host must separately allow approval requests.

What a linked device and the computer running the agents say to each other, and stand-ins for both ends.
Private: the app and the connector import it by relative path, and the connector's build copies it into its
own `dist`. No runtime dependencies in `src/contract` or `src/session`, and only APIs that browsers and Node 24
both have.

```text
src/contract   the agreement: types, limits, fail-closed validators, the table of actions
src/secure     layer 2 on both ends, and everything a linked browser keeps. See SECURITY-DESIGN.md
src/session    layer 4 over any pipe of frames: requests, large bodies, events, challenges
src/providers  ways to carry bytes, one folder each
test-kit       stand-ins and the provider test set
```

## The four layers

Mac workspace links reuse the iroh carrier, with mandatory directory admission and a separate secure channel identifier (`workspace-iroh`). The browser pins the approved host key and scopes saved links to the signed-in owner. On every connect the Mac redeems a single-use cloud session grant sent inside the secure channel before pairing or unlocking. Shared members use `workspace-wss` over an outbound gateway pair. Neither channel accepts agent sessions. The only serialized iroh route remains `iroh`.

| Layer | Owns | Interface |
| --- | --- | --- |
| 1 Provider | Carries encrypted messages. Knows nothing else | `DeviceProvider`, `HostProvider`, `MessagePipe` |
| 2 Secure channel | Who both ends are | `LinkedAccess` on the device, `LinkControl` in the connector |
| 3 Access | What this device may do | `actions`, `refusal` |
| 4 Agent calls | Requests and events | `DeviceSession`, `HostSession` |

A provider promises whole messages, in order, once each, or an end. Layer 2 still notices when that promise is
broken, and ends the connection.

## Rules

- **Unknown means refused.** Every validator checks the exact shape. A message with one extra field ends the
  connection, so a new field needs a new `PROTOCOL_VERSION`. The version is part of the handshake.
- **Every connector route needs an entry in `actions`.** One without it is refused, and a connector test fails.
- **The connector decides.** Screens may use the table to hide a button, never to allow something.
- **A send that got no answer rejects with `NoAnswer`.** Nobody knows whether it counted. Ask
  `GET /api/threads/:id/sends/:key`, and never send it again without asking.
- **Show `linkErrorText(code, hostName)`,** never the code.

## Adding a provider

Implement `DeviceProvider` and `HostProvider`, then run the shared test set against it:

```ts
import { runHostChecks, runProviderChecks, serveProviderChecks } from '../agent-link/test-kit/index.ts';
```

`serveProviderChecks` answers on the host side. `runProviderChecks` works from Node and from a browser page, so
the two ends can be different machines. `test/provider.test.ts` shows it on the memory provider.

## Stand-ins

| | |
| --- | --- |
| `MemoryNetwork` | A provider inside one process. `cut`, `offline`, `refuse`, `delay`, `corrupt`, `repeat`, `reorder`, `drop` |
| `PretendConnector` | A computer with agents: links, locks, blocks, sleeps and answers. `device()` is one more browser |
| `PretendAgents` | The agents alone. "approve", "ask" and "slow" in a message do what they say |
| `pretendDesktop` | The Mac app's bridge, with `crash()` |
| `pretendInstaller` | Every install step. Set `ends` to `ready`, `needs_sign_in` or `failed` |

They use the real frames, table and validators. They are **not secure**: nothing is encrypted and any passkey is
accepted.

### In the browser

Run `bun run dev` and open the app at `http://localhost:3000` (at `http://127.0.0.1:3000` the local connector wins
over `linked`):

- `?or3-agents=linked`: this browser is another device.
- `?or3-agents=desktop`: this browser is the Mac app's window.
- `?or3-agents=off`: back to normal. The choice lasts for the tab.

A dashed box has the buttons for the other end: link, compare the code, allow, sleep, lock, block, install. A
reload starts again with nothing linked. For faults, use the console: `or3StandIns.host.network.delay(800)`,
`or3StandIns.openclaw.ends = 'failed'`.

Production builds don't contain any of this: `app/plugins/agent-dev-stand-ins.client.ts` keeps it behind
`import.meta.dev`.

### How the app picks a way in

`agentClientKind()` in `app/composables/agents/agentTransport.ts` says `desktop`, `local`, `linked` or `none`.

- `desktop`: the bridge is on `window` and the page isn't an ordinary website.
- `linked`: something called `setLinkedSupport({ access, offers, passkey })` before the agent session was first
  used. Nothing does yet outside the stand-ins, so hosted pages stay `none`.

`useLinkedConnection()` has the state and the steps for screens: `link`, `setUp`, `unlock`, `forget`.
`useAgentSession().call` and `.onHostNews` read installs and linked devices on the computer itself.

## Checks

Run from this package directory. The test command includes the offline iroh
provider, mocked host route and Noise suites against the committed WebAssembly build. Browser and
relay journeys remain separate in [iroh-web](iroh-web/README.md).

```bash
npm run typecheck
npm test
```
