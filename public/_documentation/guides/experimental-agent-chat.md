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

Select **Agents** below **Projects**, then **+ Agent** at the top. Turn on Agents if prompted and choose **Connect**. The connector detects installed agents and uses their existing account settings.

One program can hold several agents: Hermes and Codex have profiles, and OpenClaw can have more than one agent. They share a row that says how many there are. Choose **Connect**, untick any you don’t want, then choose **Add**. Each one you add gets its own row in the sidebar and its own chats, with its own name and picture if it has them. If one can’t be added, the others stay. Read what it says, then choose **Try again**.

Agents you make later are never added for you. When you choose **+ Agent** again, a line such as **2 more in OpenClaw** offers them. Choose **Add** beside it.

Home mixes your five most recent agent conversations with chats and documents by last activity. Select a bird or title to reopen the chat. Search Home by title or agent name to find older conversations. Empty chats aren’t listed unless one is open.

Workspace owners can also put an [Agents widget](/documentation/cloud/workspace-chat-home#add-your-agents) on the start screen of empty chats. Everyone sees only their own agents there.

A badge at the bottom right of a larger avatar identifies the program behind the agent (Hermes, Codex or OpenClaw). Tabs, compact avatars and Home shortcuts skip the badge. Agents whose program OR3 doesn’t recognize have no badge.

Agents stay in the order you added them. Select an agent’s bird or name to open its latest conversation in an OR3 tab. The bird, or the agent’s own picture, appears on Home, in the workspace tab and above the chat. Birds blink and glance around independently. Closed eyes and floating Zs mean the agent is unavailable. Check its status in **Agents** to see why. The bird wakes when it reconnects. With reduced motion enabled, the awake and sleeping poses stay still. The row shows a preview of the latest message when connected. If the agent has several conversations, select the arrow beside its name to see them all. Search in **Agents** opens the matching conversations and highlights what matched. It covers titles and recent messages.

To start a chat, select the **+** beside an agent. You can also open the main **+** menu and pick one under **Agents**. With one connected agent, the menu shows it directly. If you already have an empty chat with that agent, OR3 opens it instead of adding another. A chat with unsent text is marked **Draft**. Drafts last until you close or reload the tab. Use the workspace tabs to switch between chats, documents and agents.

The first message gives a new conversation its initial title. When Hermes or Codex supplies a title it appears in the workspace tab and in the agent’s conversation list. This leaves the agent’s name unchanged.

To name a conversation yourself, open the **⋯** menu beside it in the sidebar and choose **Rename**, or use the chat’s settings. Later titles from the agent won’t replace yours. Codex also receives the new title. Hermes keeps its own.

**Delete** in the same places removes the conversation from OR3, including its messages, files and approvals, and closes its open tabs. It can’t be undone. A running reply is stopped first. If OR3 can’t confirm that it stopped, nothing is deleted. The agent keeps its own copy of the conversation. With Codex connected, you can tick a box to delete that copy too.

Select the model name near **Send** to switch models or change **Reasoning effort**. Search longer lists by model or provider. Select a model first to see which effort levels it offers. These choices apply to this agent conversation and are available between replies. Your regular OR3 model stays the same.

Type **/** at the start of a message to browse the connected agent’s commands. Keep typing to filter the list. Use ↑ and ↓ to move, Tab to insert, or Esc to dismiss. You can also tap a command. Add any arguments and send it like a message. OR3 asks before commands such as `/reset`, `/undo` or `/logout`. Hermes’s `/steer` and `/queue` are not listed. Write another message while it works instead.

Codex and Hermes conversations start in a separate OR3 folder. To work somewhere else, select the folder shown in the empty chat before your first message. You can also change it in the chat’s settings. A folder picker opens on the computer running the connector. New conversations with that agent then start in the same folder, and **Reset** returns to the OR3 folder. Your home folder, the top of the disk and OR3’s private data can’t be chosen. Once a conversation starts it keeps its folder, and so do its forks. Choosing a folder doesn’t change the agent’s permissions. If no picker can open, run the command shown there instead. It sets the folder for new conversations.

Select the **shield** beside the composer settings to see the session’s permission mode. Codex offers file, network and approval controls. Hermes controls approval for edits. Review the selected mode and working folder, then choose **Change permissions** to apply it. A less restrictive mode may let the agent take actions without asking you first.

When an agent offers `/retry`, select **Retry** under its latest reply to review the command. Choose **Run command** to repeat the request or **Cancel** to go back. Finish or clear any draft first. A retry can repeat actions and incur charges.

To try a different direction after a reply, use the fork button under the latest reply or open **Settings → Fork conversation**. The agent creates a separate session at the end of this conversation. The original thread stays in your history. The fork shares the working folder, so changes to files can affect both conversations.

When the agent reports context usage, select the ring beside **Send** to see the percentage and token count from its last report. This measures the space used in the conversation’s context window. It does not measure account credits.

When the agent shares a task plan, the checklist opens as it works. Expand the step count to review the plan later. OR3 enables the native checklist tool for Codex without changing your global settings or read-only permissions. Both Codex and Hermes decide when to send a plan. For longer tasks, ask them to track progress with their planning tool. Checkboxes in ordinary replies stay in the message.

If the agent offers no choices, the composer shows its current model or **Agent default**. Availability and cost depend on your agent’s provider and account.

Open tabs share chat and agent changes, replies and approval requests. Reloading mid-reply restores the text received so far. Each visible split pane marks its chat read. Background tabs wait until you return.

Scroll up to read earlier messages while the agent works. New text and images won’t pull you back down. Select the down arrow above the composer to jump to the latest reply and follow it again.

You can write another message while the agent works. **Send** queues messages in order above the composer. When the agent supports it and no other message is queued, choose **Add to current reply** to give it the instructions straight away. Slash commands always wait. Edit or remove queued messages above the composer. **Undo** returns a removed message to the queue and holds it until you choose **Send**. The connector keeps waiting messages encrypted on your computer and sends them itself, so you can reload or close the tab. If the reply is stopped or fails, its result is uncertain, or the connector restarts, OR3 holds what was waiting until you choose **Send**. After an uncertain result, sending a message also continues the conversation without checking that result. A message that couldn’t be sent, for example because sign-in expired, goes back to the same place. **Stop** stays beside **Send** throughout. You can stop a request while its session opens. If the agent can’t confirm a stop, check the chat before trying again.

When an agent shares its thinking, it appears in a collapsed section above the reply, as in regular chat. It is stored encrypted with the conversation and stays available after a reload. Very long thinking is cut short. Agents that share none show only the indicator.

While you wait, the same indicator you see in regular chat appears where the agent’s reply will start. It disappears when the first text arrives or the agent asks you for a decision.

When an agent reports tool calls, **Tool activity** shows each action below your message as it runs. Once the reply finishes, expand the tool count to review the actions. Failed, denied and unconfirmed calls are marked separately. Approval requests still appear on their own.

When Codex reports subagents, expand the subagent count to see their names and progress. Expand a name to inspect its reported tool calls. Hermes reports delegation requests. **Delegated** confirms the handoff. Check the reply for the result.

To rename an agent, open its chat, choose the settings button beside the paperclip, then select the pencil next to its name and **Save**. The name applies to all of that agent’s conversations on this computer. Its profile and sign-in stay the same.

Use the **paperclip** to choose files, drop them on the composer, or paste a screenshot. Review or remove attachments before sending. Agents that accept images can receive up to 5 MB in total per message in the formats shown by the picker. The connector stores new uploads and supported files returned by the agent encrypted on this computer. Select an image in chat to enlarge it, or use the download link below a file. Earlier uploads show only their filenames. The agent and its provider may keep their own copies. Small TXT, Markdown, CSV, JSON and log files are included as ordinary message text and count toward the 64,000-character message limit. OpenClaw receives them as files instead.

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

## Change an agent’s bird

Open **Change bird** in chat settings on the computer running the agent. Pick any portrait to use it across this agent’s chats. **Default** restores the provider’s bird. **Photo** uses the agent’s own picture when available.

Choose **Hatch** to generate a new bird on this computer with Bird Studio. It uses no agent credits. You can **Skip** the animation, **Keep** the bird, **Hatch again**, or go back to the grid without saving. Your last hatch stays in the grid when you switch portraits. Only keeping another hatch replaces it.

Each profile has its own choice. The connector saves the bird encrypted on this computer when you choose **Keep**. Its animation finishes in the background. If you close the page early, it resumes the next time this computer displays the bird with motion enabled. Linked devices see the selected bird when they refresh. If your browser can’t render a new bird with WebGL, you can still use the presets.

## Chat, approvals and questions

Type a message and press **Enter** or **Send**. On a phone-sized screen, **Enter** adds a new line. Replies appear as the agent writes them.

Sometimes the agent stops and asks you something. The request appears at the end of the conversation:

- A **Permission request** is asking to do something. It shows the action and the exact target, such as the command or file. Choose **Allow once** or **Deny**, or type a short reply such as "yes", "go ahead" or "no". Allowing once never grants standing access.
- A **Question** just wants an answer. It leaves one line behind once it is closed. Answering it gives no permission. It may be a set of choices or a short form. Tap a choice, write your own answer where there is room for one, or choose **Skip**. Codex sometimes asks and carries on without waiting. That question stays for up to a week, also after the reply ends or the connector restarts, and your answer is sent as your next message. **Stop** takes back the questions of the reply it stops. Don’t type passwords or keys into a form, because the agent and its provider receive the answer.

If **Deny** is the only button, OR3 can’t offer one-time approval. This can happen when the agent hasn’t provided the full action in a form OR3 can display. Deny the request and ask for a simpler action.

A typed reply answers the open permission request while its entire card is on screen, and the agent never sees the words. If you have scrolled away, OR3 takes you to the card first. If it’s taller than the available space, read it and use its buttons. It counts only when it is the whole message. "Yes, but use the other folder" goes to the agent as an ordinary message. When several requests are open, use their buttons. If a request appears while you are already typing, OR3 asks you to check it and send your reply again.

Only these cards can be approved. A message that says it is an approval request is only text, and replying "yes" to it approves nothing. A request waits for a day. If nobody answers, or the agent stops asking, nothing is allowed.

Not every agent action asks first. Each agent decides what needs permission.

## Cloud agents

> Cloud agents are a trial. They are off, and an OR3 server can’t offer Grok yet. The parts below work in our tests with a scripted agent. No real Grok Bot has been connected.

A cloud agent runs in its provider’s service, so it can answer while your computer sleeps. It gets one private chat with you. It can’t see your other chats, your documents or anything else in OR3. It never sees your computer’s agents, and it stays when they disconnect.

**Before you connect.** What you write in that chat goes to Grok’s service, under your Grok account and its terms. Grok shares a connection with [every Bot on your account](https://docs.grok.com/grok-bot/computer-and-apps#connect-an-app), so each of them could read and answer this chat.

**Connect.** Choose **Agents**, **Add agent**, then **Set up** beside Grok. OR3 shows one step at a time. You can close it, reload or switch devices and carry on with **Finish setting up**.

1. In Grok, add OR3 with the address OR3 shows. When Grok opens an OR3 page, enter the code. It works once, for ten minutes.
2. Compare the two numbers. Continue only if they are the same.
3. Ask your Bot for the routine OR3 suggests, then copy its URL and key into OR3. OR3 keeps the key encrypted on the server and never shows it again.
4. OR3 sends a test message. Grok is connected once it answers.

**Chat.** Write one message at a time. While OR3 waits, you can write the next one but not send it. After a minute you can choose **Check again** or **Stop waiting**. Stopping only ends the wait in OR3. Grok may still be working, and a late answer appears in the chat. If your connection breaks while sending, OR3 finds out what happened and never sends the message twice.

**Grok asks for your OK.** Grok decides when to ask, and you answer in Grok. OR3 can’t show or answer that request. A request from a routine [expires after about 30 minutes](https://docs.grok.com/grok-bot/troubleshooting#an-approval-expired-or-is-blocked).

**Grok can’t be reached.** Your message is kept. Check in Grok that the routine isn’t paused, then choose **Fix connection** and enter its URL and key again.

**Disconnect.** Select the agent’s name above the chat, then **Disconnect**. It can’t read or answer here from then on, but may finish what it already started. The chat stays until you delete it. Messages already sent stay with Grok. In the trial a connection also ends by itself after 24 hours. **Connect again** starts a new chat and keeps the old one.

If Grok is missing from **Add agent**, your server doesn’t offer it. Operators can read the [settings](/documentation/cloud/environment-reference#cloud-agents-trial).

## When something goes wrong

OR3 never sends a message again on its own.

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
