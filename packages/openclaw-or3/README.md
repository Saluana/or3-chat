# OR3 for OpenClaw

This plugin connects OpenClaw to OR3 as a two-way channel named `or3`, used by
OR3 Agent Chat through the connector on the same computer. The older
Sessions/Runs API at `/or3/` is still included, but is **off unless you enable
it**.

The package declares compatibility with OpenClaw `2026.7.1-2` through
`2026.12.x`. It was tested against `2026.7.1-2`, and plugin load is verified on
`2026.12.18`. The channel is experimental and unreleased: its contract is covered
by tests with a fake gateway. Live gateway turn qualification is pending provider
authentication.

## The OR3 channel

```bash
openclaw plugins install ./packages/openclaw-or3
openclaw plugins enable or3-runs
openclaw config set channels.or3.enabled true
openclaw gateway restart
```

If `plugins.allow` is configured, add `or3-runs` to its existing array. Do not
replace the array, because doing so disables every plugin ID you omit. Then
connect OpenClaw from the OR3 connector on this computer. No URL or token is
entered.

The plugin listens on `127.0.0.1` on a random port and writes that address and a
new secret to `<OpenClaw state directory>/or3-channel/peer.json`, readable only
by your user. The connector reads that file; the Gateway token is never shared.
The delivery queue is stored beside it in `queue.json`, which holds unsent
message text.

- Each OR3 chat has its own OpenClaw session. Connecting is refused unless
  OpenClaw itself files two test chats under two separate sessions.
  `channels.or3.sessionMode` can only be `per-conversation`: OpenClaw's `main`,
  `per-peer` and `per-channel-peer` scopes can share one memory between chats.
- The channel serves one agent, `plugins.entries.or3-runs.config.agentId`
  (default `main`).
- A scheduled briefing names its chat, for example
  `--announce --channel or3 --to <conversation-id>`. It is stored before it is
  sent, and retried with the same ID with increasing delays while the connector
  is offline. A delivery for which OpenClaw supplies no stable ID is refused
  rather than risk sending duplicates. Integrations calling the channel contract
  directly must pass the job's `runId` or their own `eventId`.
- You can also write first in a new chat.
- Every request the agent accepts is closed. A run that finishes without text
  sends a `completed_no_reply` notice. If the result cannot be confirmed within
  30 minutes, the chat gets an `outcome_unknown` notice and the request is shown
  as uncertain. An answer that appears only after that is not collected.
- Messages queued while the connector was away are sent as soon as it reports
  the agent connected, without waiting out the retry delay.
- A reply whose outcome is unknown is reported as uncertain and is never sent
  again automatically. If an answer arrives after its request has closed, it is
  delivered as a new message and noted in the channel's diagnostics, together
  with refused deliveries.
- Messages are text only.

Chat text cannot approve anything or run a command, including for
administrators. Messages starting with `/` or `!`, typed approvals such as
`approve <id> once`, and inline directives such as `/elevated` are refused.
Approvals belong on the trusted approval card.

## The Sessions/Runs API (opt-in)

OR3 Chat's **Agents → Connection settings** uses this API. **If you connected
that way before, enable it after upgrading**, or `/or3/` will no longer answer:

```bash
openclaw config set plugins.entries.or3-runs.config.enableLegacyRunsApi true
openclaw config set plugins.entries.or3-runs.config.allowedOrigins '["http://localhost:3000"]'
openclaw gateway restart
```

This API runs with the `operator.admin` scope. It refuses run input that types
an approval (`/approve`, `/exec-approve`, `approve <id> allow-always` and
similar), a shell command starting with `!`, `/elevated` or `/exec` anywhere,
and admin commands such as `/config`, `/gateway`, `/plugins`, `/restart` or
`/elevate`. Approvals are answered with the approval buttons. Other slash
commands, including `/model`, `/think`, skills and plugin commands, are still
passed to OpenClaw, so enable it only for people you trust with the agent.

The published `npm:@or3/openclaw@0.1.0` release contains only this API, always
on, without the refusals above.

In OR3 Chat, open **Agents → Connection settings → Advanced**, then enter:

- URL: `http://127.0.0.1:18789/or3/` (replace the host when remote)
- Token: the existing OpenClaw Gateway bearer token

OR3 detects OpenClaw automatically. The plugin reuses a string-valued Gateway
token from `gateway.auth.token` (or `OPENCLAW_GATEWAY_TOKEN`). If the Gateway
uses a password, CLI-only token, or SecretRef, set the same bearer value at
`plugins.entries.or3-runs.config.token` and the internal Gateway bearer at
`plugins.entries.or3-runs.config.gatewayToken`.

The connection uses OpenClaw's configured model catalog and thinking levels,
and reads the live built-in/plugin/skill command catalog from the Gateway.
Commands with known options render safe follow-up buttons. `/models` uses a
provider picker followed by a paginated model picker; selecting a model sends
OpenClaw's normal `/model <provider/model>` command.
The existing OR3 attachment picker sends images, documents, audio, and video
directly to OpenClaw with the message. Attachment bytes are held only until the
authenticated request is dispatched; they are not uploaded to or stored by an
OR3 relay. Attachments can total up to 20 MB per message. Mode, isolation, and
workspace controls remain hidden because this API does not implement those
per-message settings. Restart the Gateway after upgrading the plugin so
streaming and discovery code is reloaded.

Replace `http://localhost:3000` with OR3's exact browser origin. The origin can
be configured in either `gateway.controlUi.allowedOrigins` or
`plugins.entries.or3-runs.config.allowedOrigins`. Wildcard origins are not
accepted.
Keep the Gateway behind HTTPS or a trusted private network when it is not bound
to loopback.

## Releasing the bridge

Run **Release @or3/openclaw** manually to qualify a revision with its exact
package version. Push the matching `openclaw-v<version>` tag to publish the
tested tarball with npm provenance.
