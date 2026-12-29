# OR3 for OpenClaw

This plugin connects OpenClaw to OR3 as a two-way channel named `or3`, used by
OR3 Agent Chat through the connector on the same computer. The older
Sessions/Runs API at `/or3/` is still included, but is **off unless you enable
it**.

The package declares compatibility with OpenClaw `2026.7.1-2` through
`2026.12.x`. The channel is experimental and unreleased: its contract is covered
by tests with a fake gateway, and everything below was also run through a live
`2026.12.19` gateway with a scripted local model. Qualification with a real model
provider is pending.

In OR3 for Mac, expand a connected OpenClaw agent and choose **Update plugin** when available. The bundled 0.1.1 update covers both 0.1.0 channel builds and leaves linked source checkouts alone.

## The OR3 channel

An OR3 chat shows the reply as it is written, with the agent's thinking and
steps, and can stop it. Intermediate narration stays out of the transcript. It has the chat's model and thinking level, a `/` menu,
images and files in both directions, and cards for permission requests and
questions. The connector asks the plugin what it supports, so either side can be
updated first.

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
The original primary agent keeps its `instance-id`, delivery queue (`queue.json`)
and files beside it. Other agents have their own copies under
`or3-channel/agents/<agent-id>/`. Each queue contains a credential and unsent
message text. Keep these owner-only files private.

- Each OR3 chat has its own OpenClaw session. Connecting is refused unless
  OpenClaw itself files two test chats under two separate sessions.
  `channels.or3.sessionMode` can only be `per-conversation`: OpenClaw's `main`,
  `per-peer` and `per-channel-peer` scopes can share one memory between chats.
- Connect once to choose from up to 64 agents listed by the gateway. Each has
  its own binding, conversations, permissions and queue. The primary agent is
  `plugins.entries.or3-runs.config.agentId` (default `main`). Existing connections
  keep using that agent. If OpenClaw removes an agent, OR3 stops serving it and
  keeps its queue. When the gateway starts, every available agent resumes its
  pending work without waiting for the connector.
- A scheduled briefing names its agent and chat, for example
  `--agent research --announce --channel or3 --to <conversation-id>`. A reminder
  set from a chat returns to that chat. With several agents, if OpenClaw omits
  the agent, the conversation must already identify exactly one agent. OR3
  refuses ambiguous destinations. OR3 saves each message before reporting it as
  sent and retries with the same ID at increasing intervals while the connector
  is offline.
  Integrations calling the channel contract directly must pass the job's `runId`
  or their own `eventId`.
- You can also write first in a new chat.
- Every request the agent accepts is closed. A run that finishes without text
  sends a `completed_no_reply` notice. A run may take as long as it needs. Every
  30 minutes the plugin checks that OpenClaw is still working in that chat. If it
  isn't and the result cannot be confirmed, the chat gets an `outcome_unknown`
  notice and the request is shown as uncertain. An answer that appears only after
  that is not collected.
- Messages queued while the connector was away are sent as soon as it reports
  the agent connected, without waiting out the retry delay.
- A reply whose outcome is unknown is reported as uncertain and is never sent
  again automatically. If an answer arrives after its request has closed, it is
  delivered as a new message and noted in the channel's diagnostics, together
  with refused deliveries.
- Live text is a preview kept in memory. The finished answer is stored and sent
  on its own, so a restart loses the preview, never the answer. It holds
  everything the agent said for that request, not only the last part. If the
  Gateway restarts during a reply, OpenClaw resumes the work itself and its
  answer closes the request that was open.
- Stopping a reply stops it in OpenClaw. The unfinished text stays in both
  histories and is not sent as an answer.
- Files can total 5 MB per message, up to 16 files. A file from the agent that
  does not fit, or cannot be read, is named in the message instead. Files in a
  scheduled message are kept in the agent's `files` folder until delivery.
- The model and thinking level apply to that chat only. Opening the pickers does
  not create a session in OpenClaw.

When OpenClaw needs permission during a reply, OR3 shows it as a card with
**Allow once** and **Deny**, or you type a short answer such as "yes" or "no".
OR3 resolves the request itself, so the words never reach the agent, and it
never grants standing access. A request that cannot be shown in full can only be
denied there. The plugin holds an approvals connection to the Gateway only while
an OR3 reply is running. During that time OpenClaw treats an approver as
connected, so a request from another chat or a subagent waits in OpenClaw until
it is answered there or expires, instead of being refused at once. This needs a
Gateway that provides `createOperatorApprovalsGatewayClient`. With an older one,
such requests are refused as before.

Questions from the agent use a separate connection that can answer questions and
nothing else.

### Local agent discovery

The authenticated connector posts `{}` to `/or3-channel/v1/agents`. The result
contains an `agents` array with `id`, `primary`, and optional `name` and `avatar`.
The primary appears first when present. The rest follow the gateway's order.
The plugin accepts only inline PNG, JPEG or WebP bytes returned by OpenClaw.
It never downloads pictures. When the SDK supports resizing, it makes a
96-pixel thumbnail. Data URLs over 64 KiB are omitted.

Other operations take an optional `agentId` in the JSON body. Omitting it
selects the primary. An unavailable agent returns `agent_offline`. The
`describe` response identifies the selected agent before pairing.

Run `npm test` for the local suite. To include the two-agent gateway test,
set `OR3_TEST_OPENCLAW` to the absolute path of an installed `openclaw.mjs`.
The test starts a separate loopback gateway with temporary state and a
scripted local model. It checks discovery, avatar isolation, a reply from
each agent and a scheduled briefing to a chat name shared by both agents.

### Commands

A chat can run your skills and these commands: `/status`, `/model`, `/think`,
`/compact`, `/context`, `/usage`, `/fast`, `/goal`, `/skill`, `/tools`, `/learn`,
`/subagents`, `/agents`, `/models`, `/whoami` and `/help`. They run with the
`operator.write` scope, which cannot approve requests or change OpenClaw's
settings.

Every other command OpenClaw knows is refused, for administrators too: approvals,
`/exec`, `/elevated`, `!` shell commands, `/config` and other setup, and commands
added by plugins. One refused command refuses the whole message, because OpenClaw
applies several from one message. All other text is sent with OpenClaw's command
parsing off, so you can write about any command without running it.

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
