# Experimental Agent Chat

Chat with Hermes, Codex or OpenClaw in an OR3 workspace tab. The connector runs in the background on your computer. This preview supports the local development build of OR3 Chat.

## Start locally

Use a trusted checkout with dependencies installed, Node 24 or newer and macOS or Linux. From the OR3 Chat root, start the local app.

```sh
bun run dev --host 127.0.0.1 --port 3000
```

Once OR3 Chat is running, open a second terminal in the same checkout.

```sh
cd packages/agent-connector
npm run build
node dist/cli.js start
```

Keep both processes running. The first launch opens OR3 Chat with a private, single-use link. After that you can open [OR3 Chat](http://127.0.0.1:3000/chat) in any tab in the same browser profile and workspace. The browser remembers the link for up to 30 days when site storage is available.

If you restart the connector, open tabs reconnect automatically. Even a tab opened while the connector is down will keep trying. The connector tries to reuse its previous port and restore the agents that were connected when it stopped. If another app has taken that port, the connector chooses a free one. Open the new launch link once to reconnect. Paused or disconnected agents stay that way. Keep the original tab open to preserve an unsent draft.

To link another browser or renew an expired link, run `node dist/cli.js open` from the connector directory. To choose a browser, append `--print-url` and open the resulting link within two minutes. Keep the link private. Clearing site data or changing the connector port requires a new link.

Switching workspaces or turning Agents off clears open conversations and drafts from the tab’s memory. The browser keeps the link for the original workspace. Return to that workspace and enable Agents to reconnect.

Only link a local OR3 app and plugins you trust. Code running in that browser origin can access the agent session. Hosted sites cannot connect in this preview.

## Connect an agent

Select **Agents** below **Projects**, then **Add agent**. Turn on Agents if prompted and choose **Connect**. The connector detects installed agents and uses their existing account settings.

Home mixes your five most recent agent conversations with chats and documents by last activity. Select a bird or conversation title to reopen the thread. Search Home by title or agent name to find older conversations. Empty new chats stay in Agents.

Select an agent’s bird or name to open its latest conversation in an OR3 tab. The same bird appears in the workspace tab and above the chat and stays still if your device requests reduced motion. The row shows a preview of the latest message when connected. If the agent has several conversations, select the arrow beside its name to see them all. With one connected agent, **+ → New agent thread** starts a conversation directly. With several, choose the plus beside the agent you want. Use the workspace tabs to switch between chats, documents and agents.

The first message gives a new conversation its initial title. When Hermes or Codex supplies a title it appears in the workspace tab and in the agent’s conversation list. This leaves the agent’s name unchanged.

Select the model name near **Send** to switch models or change **Reasoning effort**. Search longer lists by model or provider. Select a model first to see which effort levels it offers. These choices apply to this agent conversation and are available between replies. Your regular OR3 model stays the same.

Type **/** at the start of a message to browse the connected agent’s commands. Keep typing to filter the list. Use ↑ and ↓ to move, Tab to insert, or Esc to dismiss. You can also tap a command. Add any arguments and send it like a message. OR3 asks before commands such as `/reset`, `/undo` or `/logout`. Commands that need a second message during a running turn are unavailable.

Select the **shield** beside the composer settings to see the session’s permission mode. Codex offers file, network and approval controls. Hermes controls approval for edits. Review the selected mode and working folder, then choose **Change permissions** to apply it. A less restrictive mode may let the agent take actions without asking you first.

To try a different direction after a reply, open **Settings → Fork conversation**. The agent creates a separate session at the end of this conversation. The original thread stays in your history. The fork shares the working folder, so changes to files can affect both conversations.

When the agent reports context usage, select the ring beside **Send** to see the percentage and token count from its last report. This measures the space used in the conversation’s context window. It does not measure account credits.

When the agent shares a task plan, the checklist opens as it works. Expand the step count to review the plan later. OR3 enables the native checklist tool for Codex without changing your global settings or read-only permissions. Both Codex and Hermes decide when to send a plan. For longer tasks, ask them to track progress with their planning tool. Checkboxes in ordinary replies stay in the message.

If the agent offers no choices, the composer shows its current model or **Agent default**. Availability and cost depend on your agent’s provider and account.

Scroll up to read earlier messages while the agent works. New text and images won’t pull you back down. Select the down arrow above the composer to jump to the latest reply and follow it again.

While you wait, the same indicator you see in regular chat appears where the agent’s reply will start. It disappears when the first text arrives or the agent asks you for a decision.

When an agent reports tool calls, **Tool activity** shows each action below your message as it runs. Once the reply finishes, expand the tool count to review the actions. Failed, denied and unconfirmed calls are marked separately. Approval requests still appear on their own.

When Codex reports subagents, expand the subagent count to see their names and progress. Expand a name to inspect its reported tool calls. Hermes reports delegation requests. **Delegated** confirms the handoff. Check the reply for the result.

To rename an agent, open its chat, choose the settings button beside the paperclip, then select the pencil next to its name and **Save**. The name applies to all of that agent’s conversations on this computer. Its profile and sign-in stay the same.

Use the **paperclip** to choose files, drop them on the composer, or paste a screenshot. Review or remove attachments before sending. Agents that accept images can receive up to 5 MB in total per message in the formats shown by the picker. The connector stores new uploads and supported files returned by the agent encrypted on this computer. Select an image in chat to enlarge it, or use the download link below a file. Earlier uploads show only their filenames. The agent and its provider may keep their own copies. Small TXT, Markdown, CSV, JSON and log files are included as ordinary message text and count toward the 64,000-character message limit.

ACP replies can include images, playable audio and video, and downloadable documents (up to 16 files and 10 MB combined per reply). OR3 can also recover earlier Codex images when the original PNG is still in the matching session folder. A path or URL in a reply does not give OR3 permission to open it.

Choose **Copy** below a message to copy its text. **Edit as new message** puts your earlier text in the composer. Reattach any images you want to send again.

Each card shows the folder the agent works in, whose account pays for it, where your messages go, and what it can do. Read **Can do** first: an agent keeps the file, command and network access its own setup already has. The separate OR3 working folder is not a sandbox. A card also shows the installed version when the connector can read it, with a warning if that version's compatibility isn't verified.

| Agent | What you need |
| --- | --- |
| **Hermes** | `hermes` installed with a model provider set up (`hermes model`). |
| **Codex** | The `codex-acp` adapter the card names, and Codex signed in (`codex login`). |
| **OpenClaw** | Experimental. OpenClaw 2026.7.1-2–2026.12.x (`<2027.0.0`) with the OR3 channel plugin (below). |
| **Practice agent** | Nothing. It runs no programs and calls no model, so it's a safe way to try the screens. |

### OpenClaw

OpenClaw connects through a channel plugin. Install it from your OR3 source checkout; the published `@or3/openclaw@0.1.0` release does not include the channel.

```sh
openclaw plugins install ./packages/openclaw-or3
openclaw plugins enable or3-runs
openclaw config set channels.or3.enabled true
openclaw gateway restart
```

If your `plugins.allow` list is set, add `or3-runs` to it without replacing the others. Then choose **Connect** on the OpenClaw card. No address or token is entered.

You can start a conversation yourself: choose **New agent thread** and write to OpenClaw while it is connected. OpenClaw can also send you one, such as a scheduled briefing, and you reply inside it. Each conversation has its own OpenClaw session. Messages are text only.

The channel has not yet been proven with a real agent turn on a live gateway.

If a card says one step is left, do that step yourself, then choose **Check again**. **Agent detection unavailable** means the connector couldn't check at all, which is different from finding no agents.

## Chat, approvals and questions

Type a message and press **Enter** or **Send**. On a phone-sized screen, **Enter** adds a new line. Replies appear as the agent writes them.

Sometimes the agent stops and asks you something:

- A **Permission request** is asking to do something. It shows the action and the exact target, such as the command or file. Choose **Allow once** or **Deny**. The agent's own wording appears under each button. Allowing once never grants standing access.
- A **Question** just wants an answer. It looks different, and answering it gives no permission.

Only these cards can approve anything. A message that says it is an approval request is only text, and typing "yes" in chat approves nothing. A request nobody answers expires and nothing is allowed.

Not every agent action asks first. Each agent decides what needs permission.

## When something goes wrong

OR3 never sends a message again on its own.

If the connector is running and an individual agent stays offline, select **Reconnect** beside its name. For a sign-in error, update the provider in the agent itself first. If the first message was rejected before the agent accepted it, retry in the same conversation after reconnecting. If delivery is uncertain, keep the tab open and choose **Check result** before deciding whether to send again.

## Privacy and limits

- Conversations are stored on the computer running the connector, in `~/.or3/agent-connector`. They are not synced to your OR3 account, your server or your other devices.
- The text is encrypted on disk, but anyone who can use your computer account can read it. Protect the computer and that folder.
- What you send goes to the agent, and from there to whichever model provider the agent uses. Their terms and costs apply.
- If you lose that computer, its history may be gone.

## Pause and disconnect

- If you paused the whole connector in a terminal, run `or3-agent-connector resume` on that computer, then select **Reconnect** beside each offline agent. From the connector source directory, use `node dist/cli.js resume`.
- **Pause new messages** (agent settings, then **Connection**) stops new messages to one agent until you resume.
- **Disconnect** (agent settings, then **Connection**) stops OR3 from talking to the agent. The agent, its sign-in and your files are left exactly as they are.

## Not in this preview

- **Phone access.** **Link my phone** is disabled until an independent review of the remote connection is finished.
- Connections from hosted OR3 sites.
