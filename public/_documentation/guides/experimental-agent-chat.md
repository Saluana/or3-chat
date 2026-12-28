# Experimental Agent Chat

Chat with Hermes, Codex or OpenClaw in an OR3 workspace tab. The connector runs in the background on your computer. These steps use the local development build of OR3 Chat.

Two related guides: [OR3 for Mac](/documentation/guides/experimental-mac-app) does this without a terminal, and [Link your device](/documentation/guides/experimental-linked-devices) lets you use your agents from another device.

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

Switching workspaces or turning Agents off clears open conversations and drafts from the tab’s memory. The browser keeps the link for the original workspace. Return to that workspace and turn on **Agents** in **Settings → Experimental** to reconnect. If the sidebar says Agents are turned off, choose **Open Experimental settings** to go straight there. You can link several workspaces or accounts in the same browser. Signing out of OR3 clears all saved agent links in this browser. With Agents off, only an explicit connector launch link starts a connection.

Only link a local OR3 app and plugins you trust. Code running in that browser origin can access the agent session. A hosted site can't use this local link. It reaches your agents only as a [linked device](/documentation/guides/experimental-linked-devices).

## Connect an agent

Open **Agents** in the sidebar. Choose **Add agent** for the first one or **+ Agent** to add another. Turn on Agents if prompted and choose **Connect**. For a single agent, this opens the first chat. The connector detects installed agents and uses their existing account settings.

One program can hold several agents: Hermes and Codex have profiles, and OpenClaw can have more than one agent. They share a row that says how many there are. Choose **Connect**, untick any you don’t want, then choose **Add**. Each one you add gets its own row in the sidebar and its own chats, with its own name and picture if it has them. If one can’t be added, the others stay. Read what it says, then choose **Try again**.

Agents you make later are never added for you. When you choose **+ Agent** again, a line such as **2 more in OpenClaw** offers them. Choose **Add** beside it.

Home mixes your five most recent agent conversations with chats and documents by last activity. Select a bird or title to reopen the chat. Search Home by title or agent name to find older conversations. Empty chats aren’t listed unless one is open.

Agents stay in the order you added them. Select an agent’s bird or name to open its latest conversation in an OR3 tab. The bird, or the agent’s own picture, appears on Home, in the workspace tab and above the chat. Birds blink and glance around independently. Closed eyes and floating Zs mean the agent is unavailable. Check its status in **Agents** to see why. The bird wakes when it reconnects. With reduced motion enabled, the awake and sleeping poses stay still. The row shows a preview of the latest message when connected. Select the arrow beside an agent to see its eight most recent chats. The current chat, unread chats and requests waiting for you stay visible even when they’re older. Choose **Show more** for earlier chats. Search in **Agents** checks titles and recent messages, including chats outside the visible list, and highlights matches.

To start a chat, select the **+** beside an agent. You can also open the main **+** menu and pick one under **Agents**. With one connected agent, the menu shows it directly. If you already have an empty chat with that agent, OR3 opens it instead of adding another. A chat with unsent text is marked **Draft**. Drafts last until you close or reload the tab. Use the workspace tabs to switch between chats, documents and agents.

The first message gives a new conversation its initial title. When Hermes or Codex supplies a title it appears in the workspace tab and in the agent’s conversation list. This leaves the agent’s name unchanged.

To name a conversation yourself, open the **⋯** menu beside it in the sidebar and choose **Rename**, or use the chat’s settings. Later titles from the agent won’t replace yours. Codex also receives the new title. Hermes keeps its own.

**Delete** in the same places removes the conversation from OR3, including its messages, files and approvals, and closes its open tabs. It can’t be undone. A running reply is stopped first. If OR3 can’t confirm that it stopped, nothing is deleted. The agent keeps its own copy of the conversation. With Codex connected, you can tick a box to delete that copy too.

Select the model name near **Send** to switch models or change **Reasoning effort**. Search longer lists by model or provider. Select a model first to see which effort levels it offers. These choices apply to this agent conversation and are available between replies. Your regular OR3 model stays the same.

Type **/** at the start of a message to browse the connected agent’s commands. Keep typing to filter the list. Use ↑ and ↓ to move, Tab to insert, or Esc to dismiss. You can also tap a command. Add any arguments and send it like a message. OR3 asks before commands such as `/reset`, `/undo` or `/logout`. Hermes’s `/steer` and `/queue` are not listed. Write another message while it works instead.

Codex and Hermes conversations start in a separate OR3 folder. To work somewhere else, select the folder shown in the empty chat before your first message. You can also change it in the chat’s settings. A folder picker opens on the computer running the connector. New conversations with that agent then start in the same folder, and **Reset** returns to the OR3 folder. Your home folder, the top of the disk and OR3’s private data can’t be chosen. Once a conversation starts it keeps its folder, and so do its forks. Choosing a folder doesn’t change the agent’s permissions. If no picker can open, run the command shown there instead. It sets the folder for new conversations.

Select the **shield** beside the composer settings to see the session’s permission mode. Codex offers file, network and approval controls. Hermes controls approval for edits. Review the selected mode and this chat’s working folder, then choose **Change permissions** to apply it. A less restrictive mode may let the agent take actions without asking you first.

When an agent offers `/retry`, select **Retry** under its latest reply to review the command. Choose **Run command** to repeat the request or **Cancel** to go back. Finish or clear any draft first. A retry can repeat actions and incur charges.

To try a different direction after a reply, use the fork button under the latest reply or open **Settings → Fork conversation**. The agent creates a separate session at the end of this conversation. The original thread stays in your history. The fork shares the working folder, so changes to files can affect both conversations.

When the agent reports context usage, select the ring beside **Send** to see the percentage and token count from its last report. This measures the space used in the conversation’s context window. It does not measure account credits.

When the agent shares a task plan, the checklist opens as it works. Expand the step count to review the plan later. OR3 enables the native checklist tool for Codex without changing your global settings or read-only permissions. Both Codex and Hermes decide when to send a plan. For longer tasks, ask them to track progress with their planning tool. Checkboxes in ordinary replies stay in the message.

If the agent offers no choices, the composer shows its current model or **Agent default**. Availability and cost depend on your agent’s provider and account.

Open tabs share chat and agent changes, replies and approval requests. Reloading mid-reply restores the text received so far. Each visible split pane marks its chat read. Background tabs wait until you return.

Scroll up to read earlier messages while the agent works. New text and images won’t pull you back down. Select the down arrow above the composer to jump to the latest reply and follow it again.

You can write another message while the agent works. **Send** queues messages in order above the composer. When the agent supports it and no other message is queued, choose **Add to current reply** to give it the instructions straight away. Slash commands always wait. Edit or remove queued messages above the composer. While a change is saving, the buttons on that message are disabled. **Undo** returns a removed message to the queue. The connector keeps waiting messages encrypted on your computer and sends them itself, so you can reload or close the tab. If the reply is stopped or fails, its result is uncertain, or the connector restarts, OR3 holds queued messages. A pause icon marks held messages. Tap **→** to send one. If you see **May have been sent**, check the chat before sending again. After an uncertain result, sending a message also continues the conversation without checking that result. A message that couldn’t be sent, for example because sign-in expired, goes back to the same place.

**Stop** works as soon as you send. If the reply just finished and the next queued message started automatically, **Stop** stops that follow-up. A separate request started on another device keeps running. If the agent can’t confirm a stop, check the chat before trying again.

When an agent shares its thinking, it appears in a collapsed section above the reply, as in regular chat. It is stored encrypted with the conversation and stays available after a reload. Very long thinking is cut short. Agents that share none show only the indicator.

While you wait, the same indicator you see in regular chat appears where the agent’s reply will start. It disappears when the first text arrives or the agent asks you for a decision.

When an agent reports tool calls, **Tool activity** shows each action below your message as it runs. Once the reply finishes, expand the tool count to review the actions. Failed, denied and unconfirmed calls are marked separately. Approval requests still appear on their own.

When Codex reports subagents, expand the subagent count to see their names and progress. Expand a name to inspect its reported tool calls. Hermes reports delegation requests. **Delegated** confirms the handoff. Check the reply for the result.

To rename an agent, open its chat, choose the settings button beside the paperclip, then select the pencil next to its name and **Save**. The name applies to all of that agent’s conversations on this computer. Its profile and sign-in stay the same.

Use the **paperclip** to choose files, drop them on the composer, or paste a screenshot. Use **×** on a preview to remove just that file. If the combined size is too large, OR3 shows the limit and keeps your draft so you can choose which files to remove.

Agents that accept images can receive up to 5 MB in total per message in the formats shown by the picker. The connector stores new uploads and supported files returned by the agent encrypted on this computer. Select an image in chat to enlarge it, or use the download link below a file. Earlier uploads show only their filenames. The agent and its provider may keep their own copies. Small TXT, Markdown, CSV, JSON and log files are included as ordinary message text and count toward the 64,000-character message limit. OpenClaw receives them as files instead.

ACP replies can include images, playable audio and video, and downloadable documents (up to 16 files and 10 MB combined per reply). OR3 can also recover earlier Codex images when the original PNG is still in the matching session folder. A path or URL in a reply does not give OR3 permission to open it.

Choose **Copy** below a message to copy its text. **Edit as new message** puts your earlier text in the composer. Reattach any images you want to send again.

Each row has one button: **Connect**, **Sign in**, **Set up** or **Open chat**. An agent uses its own account and keeps the file, command and network access its own setup already has. Select the arrow for details: the account, where your messages go, what the agent can access, the folder it works in and its version, with a note if OR3 hasn’t been checked with that version. The separate OR3 working folder is not a sandbox.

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

If your `plugins.allow` list is set, add `or3-runs` to it without replacing the others. Then choose **Connect** on the OpenClaw row. No address or token is entered.

You can start a conversation yourself: start a **New chat** and write to OpenClaw while it is connected. OpenClaw can also send you one, such as a scheduled briefing, and you reply inside it. Each conversation has its own OpenClaw session. When OpenClaw needs permission for something, OR3 shows the same permission card as for other agents.

With the current plugin you also get:

- Replies, thinking and tool activity as they happen, and **Stop**.
- The model and **Reasoning effort** picker. Your choice applies to this chat only.
- The **/** menu with everyday commands such as `/model`, `/think`, `/status` and `/compact`, and your skills.
- Files both ways, up to 5 MB in total per message. You can send images, PDFs and text files. Files OpenClaw sends back appear in the chat.
- OpenClaw’s questions as cards.

Commands that approve actions, open a shell or change OpenClaw’s setup don’t run from chat, so a message can never raise its own permissions. Use them on the computer running OpenClaw. A refused command isn’t sent. Its text stays in the composer, and a note above it says why. Instead of `/new` or `/reset`, start a **New chat**.

If you connected with an older plugin, install it again with the commands above, then restart the connector. Until then the chat keeps working, with finished text replies and permission cards.

If OpenClaw restarts in the middle of a reply, it picks the work up again and the answer arrives in the same chat.

The channel has been tested with a live OpenClaw 2026.12.19 gateway and a scripted model. It has not yet been tested with a real model provider.

If a row says **Set up**, select it for the steps, do them yourself, then choose **Check again**. **Agent detection unavailable** means the connector couldn't check at all, which is different from finding no agents.

## Chat, approvals and questions

Type a message and press **Enter** or **Send**. On a phone-sized screen, **Enter** adds a new line. Replies appear as the agent writes them.

Sometimes the agent stops and asks you something. The request appears at the end of the conversation:

- A **Permission request** is asking to do something. It shows the action and the exact target, such as the command or file. Choose **Allow once** or **Deny**, or type a short reply such as "yes", "go ahead" or "no". Allowing once never grants standing access.
- A **Question** just wants an answer. It leaves one line behind once it is closed. Answering it gives no permission. Tap an answer row to choose it. When the agent accepts a custom answer, type it below the choices and tap **→** or press **Enter**. For a longer form, complete the fields and choose **Send**. Choose **Skip** to leave a question unanswered. Codex sometimes asks and carries on without waiting. That question stays for up to a week, also after the reply ends or the connector restarts, and your answer is sent as your next message. **Stop** takes back the questions of the reply it stops. Don’t type passwords or keys into a form, because the agent and its provider receive the answer.

A typed reply answers the open permission request while its card is on screen, and the agent never sees the words. If you have scrolled away, OR3 takes you to the card first. It counts only when it is the whole message. "Yes, but use the other folder" goes to the agent as an ordinary message. When several requests are open, use their buttons. If a request appears while you are already typing, OR3 asks you to check it and send your reply again.

Only these cards can be approved. A message that says it is an approval request is only text, and replying "yes" to it approves nothing. A request waits for a day. If nobody answers, or the agent stops asking, nothing is allowed.

Not every agent action asks first. Each agent decides what needs permission.

## When something goes wrong

If a chat fails to load, leave it open. OR3 retries automatically. You can open a new chat or fork even while the conversation list is refreshing.

If the connection drops while you send a follow-up, OR3 checks whether the message is queued or already sent before returning it to your draft. It never sends a message again on its own.

If a send is uncertain, choose **Check result**. A message still waiting in the queue stays there. If the connector has no record of it, OR3 puts the text and attachments back in your draft. If you lose the connection while editing a queued message, check the queue before sending the recovered draft.

If the agent can’t resume a conversation, choose **Start a new chat**. The old chat stays in the sidebar. In the new one, the agent starts without earlier messages, and nothing is sent automatically.

If an agent stops, OR3 starts it again by itself, trying less often each time. To try straight away, select **Reconnect** beside its name. If Codex is signed out, select **Sign in** and finish on the ChatGPT page that opens on that computer. Your draft stays in place, and OR3 never sees your password or key. If OR3 can’t open the page, or for Hermes, copy the command shown, run it in a terminal on that computer, then select **Check again**. If the first message was rejected before the agent accepted it, retry in the same conversation after reconnecting. If delivery is uncertain, keep the tab open and choose **Check result** before deciding whether to send again.

## Privacy and limits

- Conversations are stored on the computer running the connector, in `~/.or3/agent-connector`. They are not synced to your OR3 account or your server. A device you link reads them from this computer.
- The text is encrypted on disk, but anyone who can use your computer account can read it. Protect the computer and that folder.
- What you send goes to the agent, and from there to whichever model provider the agent uses. Their terms and costs apply.
- If you lose that computer, its history may be gone.

## Pause and disconnect

- If you paused the whole connector in a terminal, run `or3-agent-connector resume` on that computer. In the Mac app, choose **Resume** in the menu bar. Your agents connect again by themselves. From the connector source directory, use `node dist/cli.js resume`.
- **Pause new messages** (agent settings, then **Connection**) stops new messages to one agent until you resume.
- **Disconnect** (agent settings, then **Connection**) stops OR3 from talking to the agent. The agent, its sign-in and your files are left exactly as they are. Add the agent again and its chats come back.

## Other devices

[Link your device](/documentation/guides/experimental-linked-devices) lets you chat from another device through your OR3 site. It is experimental, and nobody outside the project has reviewed its security. Read [what linked devices protect](/documentation/guides/experimental-linked-devices-privacy) first.
