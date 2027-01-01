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

Open **Agents** in the sidebar. Choose **Add agent** for the first one or **+ Agent** to add another. Look for the provider logo beside each name. Tabs, the sidebar, chat settings and the Mac **Agents** list keep your agent’s bird or photo. Turn on Agents if prompted and choose **Connect**. For a single agent, this opens the first chat. The connector detects installed agents and uses their existing account settings.

On Mac, **Add agent** opens with **All** selected when both sources are available. Choose **On this Mac** or **Cloud** to narrow the list. Select a connected agent to open its chat or use **…** to manage it. With a keyboard, press **Enter** to expand a setup row, then **Tab** to reach its action.

OR3 groups Hermes profiles, Codex profiles and OpenClaw agents by program. Each row shows how many you can connect. Choose **Connect**, then select an agent to open its chat. To add several, choose **Select multiple**, tick the ones you want and choose **Add**. **Add all** connects every available agent in the group. Each one you add gets its own row in the sidebar and its own chats, with its own name and picture if it has them. If one can’t be added, the others stay. Read what it says, then choose **Try again**.

Agents you make later are never added for you. When you choose **+ Agent** again, a line such as **2 more in OpenClaw** offers them. Choose **Add** beside it.

Home mixes your five most recent agent conversations with chats and documents by last activity. Select a bird or title to reopen the chat. Search Home by title or agent name to find older conversations. Empty chats aren’t listed unless one is open.

Workspace owners can also put an [Agents widget](/documentation/cloud/workspace-chat-home#add-your-agents) on the start screen of empty chats. Everyone sees only their own agents there.

A badge at the bottom right of a larger avatar identifies the program behind the agent (Hermes, Codex or OpenClaw). Tabs, compact avatars and Home shortcuts skip the badge. Agents whose program OR3 doesn’t recognize have no badge.

Agents stay in the order you added them. Select an agent’s bird or name to open its latest conversation in an OR3 tab. The bird, or the agent’s own picture, appears on Home, in the workspace tab and above the chat. Birds blink and glance around independently. Their movements change while waiting, thinking or working, when a new answer is ready and when a message needs attention. Closed eyes and floating Zs mean the agent is unavailable. Check its status in **Agents** to see why. The bird wakes when it reconnects. With reduced motion enabled, the awake and sleeping poses stay still. The row shows a preview of the latest message when connected. Select the arrow beside an agent to see its eight most recent chats. The current chat, unread chats and requests waiting for you stay visible even when they’re older. Choose **Show more** for earlier chats. Search in **Agents** checks titles and recent messages, including chats outside the visible list, and highlights matches.

To start a chat, select the **+** beside an agent. You can also open the main **+** menu and pick one under **Agents**. With one connected agent, the menu shows it directly. If you already have an empty chat with that agent, OR3 opens it instead of adding another. A chat with unsent text is marked **Draft**. Drafts last until you close or reload the tab. Use the workspace tabs to switch between chats, documents and agents.

The first message gives a new conversation its initial title. When Hermes or Codex supplies a title it appears in the workspace tab and in the agent’s conversation list. This leaves the agent’s name unchanged.

To name a conversation yourself, open the **⋯** menu beside it in the sidebar and choose **Rename chat**, or use the chat’s settings. Later titles from the agent won’t replace yours. Codex also receives the new title. Hermes keeps its own.

**Delete chat** in the same places removes the conversation from OR3, including its messages, files and approvals, and closes its open tabs. It can’t be undone. A running reply is stopped first. If OR3 can’t confirm that it stopped, nothing is deleted. The agent keeps its own copy of the conversation. With Codex connected, you can tick a box to delete that copy too.

Select the model name near **Send** to switch models or change **Reasoning effort**. Search longer lists by model or provider. Select a model first to see which effort levels it offers. These choices apply to this agent conversation and are available between replies. Your regular OR3 model stays the same.

Type **/** at the start of a message to browse the connected agent’s commands. Keep typing to filter the list. Use ↑ and ↓ to move, Tab to insert, or Esc to dismiss. You can also tap a command. Add any arguments and send it like a message. OR3 asks before commands such as `/reset`, `/undo` or `/logout`. Hermes’s `/steer` and `/queue` are not listed. Write another message while it works instead.

Codex and Hermes conversations start in a separate OR3 folder. To work somewhere else, select the folder shown in the empty chat before your first message. You can also change it in the chat’s settings. A folder picker opens on the computer running the connector. Your choice applies to this chat. Turn on **Use for new chats with this agent** if you want the same folder next time. **Reset** returns to the OR3 folder. Update the connector if it doesn’t support choosing a folder for just this chat. Your home folder, the top of the disk and OR3’s private data can’t be chosen. Once a conversation starts it keeps its folder, and so do its forks. Choosing a folder doesn’t change the agent’s permissions. If no picker can open, run the command shown there instead. It sets the folder for new conversations.

Select the **shield** beside the composer settings to see the session’s permission mode. Codex offers file, network and approval controls. Hermes controls approval for edits. Review the selected mode and this chat’s working folder, then choose **Change permissions** to apply it. A less restrictive mode may let the agent take actions without asking you first.

When an agent offers `/retry`, select **Retry** under its latest reply to review the command. Choose **Run command** to repeat the request or **Cancel** to go back. Finish or clear any draft first. A retry can repeat actions and incur charges.

To try a different direction after a reply, use the fork button under the latest reply or open **Settings → Fork conversation**. The agent creates a separate session at the end of this conversation. The original thread stays in your history. The fork shares the working folder, so changes to files can affect both conversations.

When the agent reports context usage, select the ring beside **Send** to see the percentage and token count from its last report. This measures the space used in the conversation’s context window. It does not measure account credits.

When available, reasoning appears above tool activity. Answered questions appear with their answers before the reply. Update the OR3 channel plugin in OpenClaw if you see progress comments labeled as reasoning.

When the agent shares a task plan, expand the step count to see the checklist and tool activity together. OR3 enables the native checklist tool for Codex without changing your global settings or read-only permissions. Both Codex and Hermes decide when to send a plan. For longer tasks, ask them to track progress with their planning tool. Checkboxes in ordinary replies stay in the message.

If the agent offers no choices, the composer shows its current model or **Agent default**. Availability and cost depend on your agent’s provider and account.

Open tabs share chat and agent changes, replies and approval requests. Reloading mid-reply restores the text received so far. In split view, replies in the other pane stay unread until you focus it. Switching back to the browser only marks the focused chat read.

In Blank, Liquid Glass, Material, Retro and Cyberpunk, a muted dash marks an idle chat in another pane. A colored segment moves while a local agent works or a cloud agent replies. With reduced motion, the segment stays still. Queued messages keep the idle dash until pickup. A solid dash marks an unread reply. Carbon uses a top edge and a status dot.

Scroll up to read earlier messages while the agent works. New text and images won’t pull you back down. Select the down arrow above the composer to jump to the latest reply and follow it again.

While the agent works, typing replaces **Stop** with the send arrow. Clear the draft or send it to bring **Stop** back. **Send** queues messages in order above the composer. When the agent supports it and no other message is queued, choose **Add to current reply** to give it the instructions straight away. Slash commands always wait. Edit or remove queued messages above the composer. **Edit** keeps the message in place with its files and leaves your current draft alone. Messages behind it wait until you choose **Save** or **Cancel**. While a change is saving, the buttons on that message are disabled. **Undo** returns a removed message to the queue. The connector keeps waiting messages encrypted on your computer and sends them itself, so you can reload or close the tab. If the reply is stopped or fails, its result is uncertain, or the connector restarts, OR3 holds queued messages. A pause icon marks held messages. Tap **→** to send one. If you see **May have been sent**, check the chat before sending again. After an uncertain result, sending a message also continues the conversation without checking that result. A message that couldn’t be sent, for example because sign-in expired, goes back to the same place.

**Stop** works as soon as you send. If the reply just finished and the next queued message started automatically, **Stop** stops that follow-up. A separate request started on another device keeps running. If the agent can’t confirm a stop, check the chat before trying again.

When an agent shares its thinking, it appears in a collapsed section above the reply, as in regular chat. It is stored encrypted with the conversation and stays available after a reload. Very long thinking is cut short. Agents that share none show only the indicator.

While you wait, the same indicator you see in regular chat appears where the agent’s reply will start. It disappears when the first text arrives or the agent asks you for a decision.

When an agent reports tool calls, expand the summary below your message to review its actions while it works or after it finishes. If shown, the elapsed time runs from your message to the last reported tool action. Failed, denied and unconfirmed calls are marked separately. Approval requests still appear on their own.

When Codex reports subagents, expand the subagent count to see their names and progress. Expand a name to inspect its reported tool calls. Hermes reports delegation requests. **Delegated** confirms the handoff. Check the reply for the result.

To rename the agent itself, open its chat, choose the settings button beside the paperclip and select the pencil next to its name. In OR3 for Mac, **Rename agent** is also under the arrow on the agent’s row on the **Agents** page. The new name appears in all of that agent’s conversations and on linked devices. The conversations keep their titles, and the agent’s profile and sign-in stay the same. A linked browser can’t rename an agent, so do it on the computer running it.

Use the **paperclip** to choose files, drop them on the composer, or paste a screenshot. Use **×** on a preview to remove just that file. If the combined size is too large, OR3 shows the limit and keeps your draft so you can choose which files to remove.

Agents that accept images can receive up to 5 MB in total per message in the formats shown by the picker. The connector stores new uploads and supported files returned by the agent encrypted on this computer. Select an image in chat to enlarge it, or use the download link below a file. Earlier uploads show only their filenames. The agent and its provider may keep their own copies. Small TXT, Markdown, CSV, JSON and log files are included as ordinary message text and count toward the 64,000-character message limit. OpenClaw receives them as files instead.

ACP agents can attach up to 16 files totaling 10 MB per reply. Select an image to enlarge it or play supported audio and video in chat. Select the filename below a preview or the file row for a ZIP, document or other download. If playback fails, you can still download the file. The agent needs to embed the file contents. OR3 can also recover earlier Codex images when the original PNG is still in the matching session folder. A path or URL in a reply does not give OR3 permission to open it.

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

Open **Change bird** in chat settings on the computer running the agent. In a signed-in OR3 for Mac workspace, this opens the picker on your Mac. You can also expand the agent’s row in the Mac’s **Agents** panel. Pick any portrait to use it across this agent’s chats. **Default** restores the provider’s bird. **Photo** uses the agent’s own picture when available.

Your choice also updates the **Agents** and **Single agent** widgets on [Home](/documentation/cloud/workspace-chat-home) and in **Customize**. When a hatched bird can’t appear in 3D, Single agent uses its saved portrait. **Preview** and the widget gallery use sample birds.

Choose **Hatch** to generate a new bird on this computer with Bird Studio. It uses no agent credits. You can **Skip** the animation, **Keep** the bird, **Hatch again**, or go back to the grid without saving. Your last hatch stays in the grid when you switch portraits. Only keeping another hatch replaces it.

Each profile has its own choice. The connector saves the bird encrypted on this computer when you choose **Keep**. Its animation finishes in the background. If you close the page early, it resumes the next time this computer displays the bird with motion enabled. Linked devices see the selected bird when they refresh. If your browser can’t render a new bird with WebGL, you can still use the presets.

## Chat, approvals and questions

Type a message and press **Enter** or **Send**. On a phone-sized screen, **Enter** adds a new line. Replies appear as the agent writes them.

Sometimes the agent stops and asks you something. The request appears at the end of the conversation:

- A **Permission request** is asking to do something. It shows the action and the exact target, such as the command or file. Choose **Allow once** or **Deny**, or type a short reply such as "yes", "go ahead" or "no". Allowing once never grants standing access.
- A **Question** just wants an answer. The chat keeps the question and your answer together. Answering it gives no permission. Tap a row to answer immediately when indicated. If you write a note first, you can select a choice before sending. When the agent accepts a custom answer, type it below the choices and tap **→** or press **Enter**. For a longer form, complete the fields and choose **Send**. Choose **Skip** to leave a question unanswered. Codex sometimes asks and carries on without waiting. That question stays for up to a week, also after the reply ends or the connector restarts, and your answer is sent as your next message. **Stop** takes back the questions of the reply it stops. Don’t type passwords or keys into a form, because the agent and its provider receive the answer.

With focus in the agent chat, press **⌘⇧.** or **Ctrl+Shift+.** to review the latest pending request. Tab to a decision, then use Left and Right to move between buttons. Press Enter or Space to choose. Moving focus grants no permission.

If **Deny** is the only button, OR3 can’t offer one-time approval. This can happen when the agent hasn’t provided the full action in a form OR3 can display. Deny the request and ask for a simpler action.

A typed reply answers the open permission request while its entire card is on screen, and the agent never sees the words. If you have scrolled away, OR3 takes you to the card first. If it’s taller than the available space, read it and use its buttons. It counts only when it is the whole message. "Yes, but use the other folder" goes to the agent as an ordinary message. When several requests are open, use their buttons. If a request appears while you are already typing, OR3 asks you to check it and send your reply again.

Only these cards can be approved. A message that says it is an approval request is only text, and replying "yes" to it approves nothing. A request waits for a day. If nobody answers, or the agent stops asking, nothing is allowed.

Not every agent action asks first. Each agent decides what needs permission.

## Message times

The time beside **Copy** on a completed agent reply is when OR3 or your local connector received it. Times use your local clock. Hover for the date and seconds. In cloud chats, **Sent** means OR3 has accepted your message. **Read** replaces it when the connector first retrieves the message. The agent may still need approval before replying.

## Cloud agents

In a connected agent’s details, **Open ChatGPT** or **Open Muse** opens the service in a new browser tab on the device you’re using.

> Cloud agents are an opt-in trial. The server needs an inbox-enabled SQLite or [Convex provider](/documentation/cloud/provider-convex#cloud-agent-inboxes). [Server settings](/documentation/cloud/environment-reference#cloud-agents-trial) determine what appears under **Add agent**. The ChatGPT Dot flow has been tested with a connected Dot. Muse supports optional automatic replies. Grok Bot can check on request or through a polling routine.

A cloud agent runs in its provider’s service. It gets one private chat and the messages and attachments you send there. You can give it access to individual tools in this workspace.

### Get files from a cloud agent

Ask the agent to attach the finished file in its reply. For example, ask it to “Make a CSV of these results and attach it here.” Select the filename to download it. Images open in a larger view and supported audio and video play in chat. ZIPs, documents and other files appear with their name and size. Files stay with the conversation after you disconnect.

An MCP agent can include up to four files totaling 2 MB in one reply. Some services have smaller limits or can only send text. If your agent sees an older version of `inbox_reply` without `attachments`, refresh the connector’s tool list. A path on the agent’s computer or an external link won’t create an attachment.

### Choose agent tools

1. Open the connected agent’s chat, select its name above the messages and open **Tool access**.
2. Search for a tool or select **Show more tools**. **Enabled only** shows the tools you’ve allowed. A link to a filtered list reopens it for users who already have access to the agent.
3. Select a tool. Each starts **Off**. Choose **Ask first** to review each request or **Always allow** to let the agent use it without asking. On a phone, swipe down from the handle to close settings.
4. Send a request. Keep the chat open for tools that run on your device. Review the action and choose **Allow once** or **Decline**. To approve this and future requests, open the arrow beside **Allow once** and choose **Always allow**. OR3 saves that permission for this agent and tool after the action succeeds.

Each permission covers the whole tool, including the records it can access. The result goes to the connected service. Anyone who can use the same connection may exercise those permissions while a message is waiting. For example, you can allow a plugin to search and require approval for edits.

To revoke a permission, choose **Off**. This blocks new calls and further result retrieval. Work that has already started may finish. Check the destination before repeating an uncertain action. If a tool changed, turn it off and review the new version.

If **Tool access** is missing, check workspace write access and the [inbox provider](/documentation/cloud/environment-reference). If the agent only sees inbox tools, refresh its MCP tool list. If your existing Muse automation forbids all other tools, review and copy the updated instructions for its hook and backup. Tools that require an ordinary chat, its attachments, or a background job need that context.

Open **About** with the sliders beside the attachment button. While a message is waiting, you can write the next one. Send it after the agent replies or choose **Stop waiting**. Find earlier conversations under **Disconnected chats** or by searching. **Connect in a new chat** leaves the old conversation there.

### Automatic delivery and offline birds

Open the warning icon beside **Send** to check file errors or see whether delivery is **Offline** or **Backup only**. A spinner on the paperclip means files are still being prepared.

A sleeping bird marked **Offline** means automatic delivery has stopped checking in. Choose the sliders beside the attachment button to see connection details. The chat and drafts stay in place. OR3 checks delivery status once a minute while visible and when you return. It uses existing check-ins without sending test messages.

- **Muse** shows **Offline** after three minutes without contact from a previously active hook. A new poll wakes the bird. **Backup only** means the primary hook is quiet but a backup checked within 45 minutes. Messages can still wait in the inbox. Manual chats and hooks awaiting their first poll have no inactivity timeout.
- **Dot** goes offline if ChatGPT stops monitoring the chat or lets its subscription expire. Subscriptions last up to an hour. Monitoring resumes when ChatGPT renews or subscribes again. OR3 then retries notifications it knows were never sent. If delivery was uncertain, ask your Dot to check once.

A check-in only shows that the delivery channel is active. It does not mean the agent has read your message or can answer immediately.

### Muse

Muse can check on demand or watch for new messages with a hook. Keep the connector private. Anyone who can use it can read the waiting message and its attachments and reply in this chat.

1. Sign in to OR3 and turn on **Settings → Experimental → Agents**. In **Agents → + Agent → Muse**, copy **Setup message**. Send it in [Muse](https://muse.ai/) in the same browser profile.
2. On the **OR3 Chat** card in Muse, choose **Connect**. Review the connector notice and choose **Continue**. Enter `or3-muse` in **Client ID**, then **Add**. No client secret is needed.
3. Check the account and workspace on the OR3 page, then choose **Connect**. Return to Muse to review any test request. After Muse returns the six test digits, choose **Open chat** for manual delivery or set up automatic replies. When the hook checks in, OR3 opens the chat for you. Never paste your password or an authorization code into the conversation.

If Muse reports **403** during the token exchange, approval alone did not connect it. Cancel the unfinished setup. Ask the operator to check whether the token POST reached OR3 before trying again. A temporary tunnel may accept discovery and browser approval while the token request never arrives. Use a stable HTTPS endpoint for an ongoing connection.

To get automatic replies, choose **Set up automatic replies** after the test or in **About**. Expand **Setup message**, copy it into Muse and approve replies for this chat. Keep the hook running in Muse. Anyone with the signal link can detect a waiting message. Only the authenticated connector can read or answer it.

For a fallback, select **Include 15-minute backup checks** before copying the setup message. If the hook is already running, open **Backup checks**. Send the message in Muse and review the schedule there. The backup checks the inbox every 15 minutes and confirms a waiting message a minute later. This can use up to 96 scheduled checks per day.

For more frequent activity, select **Add silent clock checks for 5-minute spacing**. This asks Muse to check the local clock five and ten minutes after each backup, for up to 288 scheduled checks per day in total. The extra checks can count toward your Muse allowance. Only the backup checks the inbox. Scheduling and delivery depend on Muse. OR3 cannot see when the clock checks run. Changing the checkbox only changes the message you copy. Remove unwanted tasks in Muse.

**Waiting for Muse** means OR3 saved your message. **Queued for the next backup check** means only the backup is checking for messages. A recent poll does not prove Muse has read it. After three minutes unread, OR3 shows a delay and changes the signal. It changes again after six minutes. At nine minutes you can choose **Retry delivery** to signal the same message again.

**Muse is replying…** means Muse picked up your message. If there’s no reply after five minutes, OR3 offers the same request for recovery, up to two additional pickups. The first read time stays the same. **Retry delivery** also appears if a recovery signal goes unanswered for three minutes or the last pickup goes five minutes without a reply. A slow worker can still answer. Only one answer is saved. Once a tool call is recorded, OR3 avoids starting a second worker for that message. Check the tool’s status before taking further action.

With the updated hook, a follow-up sent within about 22 seconds of a reply can reach the same worker immediately. After that, the hook wakes Muse again. To update an existing hook, open **Update automatic replies**, copy the instructions and send them to Muse. They keep one poll open at a time and let the same worker answer a follow-up with its own request ID.

**Turn off automatic replies** invalidates the signal link. A reply already underway can still arrive. Remove the hook, backup and any clock checks in Muse. Clock checks can keep running after you turn off replies. Use **Disconnect** to revoke the connector. The connection expires after 30 days without a successful token refresh. Idle checks alone don’t renew it.

For a single check, choose **Check once** in **About** or send this in Muse:

> Check OR3 Chat once with inbox_read. If a message is waiting, answer it with inbox_reply using the same requestId. For a connection test, reply with just the six digits.

### ChatGPT Dot

Use a private plugin. Any ChatGPT conversation with permission to use that connection can read and answer the pending message in this inbox. OR3 cannot verify which Dot replied. Messages are readable by your OR3 server and go to ChatGPT under your account.

#### Connect your Dot

In **Agents → + Agent → ChatGPT Dot**, copy the **Server URL**. Keep OR3 open and use the same browser profile for ChatGPT.

1. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **+ → Add custom MCP server**.
2. Name it **OR3 Chat**. Paste the full HTTPS address ending in `/api/mcp` under **Server URL**. Keep **OAuth**. Even if the site uses a temporary tunnel, use **Server URL**.
3. Review the warning and choose **Create as a plugin** if you trust the server. On **Connect ChatGPT to OR3?**, check the account and workspace, optionally change the chat name and choose **Connect**. This grants access to a new private chat only.

If sign-in expires, start sign-in again from ChatGPT. You can leave the setup instructions open while you fill in the form. There are no codes to enter or compare.

**Asked for a client ID?** Under **Advanced OAuth settings**, choose **Client Identifier Metadata Document (CIMD)** if available. Otherwise select **User-Defined OAuth Client** and copy the ID under **Need a client ID?** in OR3. Leave the secret and base scopes blank, keep token authentication at **none** and leave both default scopes (`inbox.read` and `inbox.reply`) checked.

#### Test automatic replies

Finish installing the private plugin in ChatGPT. Check for the tools `inbox_read`, `inbox_reply` and `attachment_request` and the event `inbox.message`. Enable the plugin in your Dot, send the monitoring request from OR3 and review any approval prompts. Automatic replies require event subscriptions on your account.

OR3 waits for a subscription, then sends a separate six-digit test message. Once your Dot answers and monitoring is ready, choose **Open chat**. Send a short, unique message from OR3. You should get one answer without prompting your Dot again. For a Mac trial, keep Terminal open and the Mac awake.

Only one message can wait at a time. If monitoring stops, choose the sliders beside the attachment button, copy the request again, send it in the same Dot and choose **Check again**. For a missed message, ask the Dot to check the OR3 inbox. Stopping a wait does not cancel work in ChatGPT.

#### Send files to your Dot

Use the paperclip, drop files on the message box, or paste a screenshot. Review the attachments and remove any you don’t want to send. You can send up to four files together, with or without a message.

- **Images** — OR3 scales PNG, JPEG and WebP images to fit, then sends JPEG copies. The combined limit is 512 KB after compression.
- **Documents** — OR3 extracts readable text from PDFs and Word (.docx) files on this device. Only the text is sent. Attach screenshots for diagrams, scanned pages or layouts.
- **Text and code** — Attach UTF-8 text such as CSV, Markdown, JSON or source code. OR3 includes up to 32 KB of text inline. Larger files arrive as downloads. Images and downloads share a 512 KB limit.

Each sent copy has a private link. Anyone with the link can download that file once, for up to 24 hours or until the connection ends, whichever comes first. Keep links private. Disconnecting or deleting the conversation blocks future downloads. Copies already downloaded stay with the recipient.

If a download fails, ask your Dot to request a fresh link with `attachment_request`. If ChatGPT only lists the two original tools, your Dot can call `inbox_read` again while the message is waiting. Once it replies, attach the file again if it needs another copy.

Files you haven’t sent stay in memory. Reloading clears them. Sent copies are saved with the conversation on your OR3 server. Select an image to enlarge it or a file to download the sent copy. Anyone who can use the connected plugin may see what you send. The provider may keep a copy.

The bird on a cloud chat tab matches the Agents sidebar. It sleeps when the agent is disconnected.

Open the sliders beside the attachment button and choose **Disconnect** to end access and keep the OR3 history. Also remove the plugin in ChatGPT. Dot trial access ends 24 hours after approval. A new connection starts a new chat.

### Grok Bot

Grok shares a connector with [every Bot on your account](https://docs.grok.com/grok-bot/computer-and-apps#connect-an-app). Any of those Bots can read and answer this chat, including files you send. Naming a Bot in OR3 helps you recognize the chat. It does not restrict access to that Bot.

1. In **Agents → Add agent → Grok Bot**, copy the **Server URL** and **Client ID**. Sign in to OR3 in the browser Grok opens.
2. In Grok Bot, choose **Connect apps → Add a custom connector**. Name it **OR3 Chat** and choose **Remote HTTPS** on **Grok Bot’s computer**.
3. Paste the URL and `or3-grok`. Leave the headers and secret blank. Choose **Add plugin → Connect**.
4. Check the account and workspace in OR3, name the new chat and choose **Connect**. Return to setup and send the **Check inbox** message to your Bot. Review any approvals in Grok. The six-digit reply activates the chat.

**Check once.** When you send a message in OR3, choose **Check in Grok Bot** and send the copied prompt to your Bot. OR3 keeps the message queued until a Bot checks. [Grok’s MCP client](https://docs.grok.com/grok-bot/mcp) does not support Dot’s event subscriptions. If the connector needs authentication, reopen **Connect apps** and check its status before sending another message.

**Automatic text replies.** Open chat settings and expand **Set up automatic replies**. Send the setup message to the Bot you want to use. Review the routine in Grok Bot and keep just one per inbox. It watches `inbox_read` for a new request ID. In a live trial, an answer took about 15 minutes. Timing depends on Grok. OR3 cannot tell whether the routine is active. For a faster reply, use **Check in Grok Bot** on the queued message.

**Stop automatic checks.** Pause or delete the routine in Grok Bot. A time limit in the instructions may stop replies while polling continues.

Access expires 30 days after the last successful token refresh. **Disconnect** in chat settings revokes access and keeps the history. Remove the connector in Grok too. A new approval creates a new chat. If Grok Bot is missing, check the [server settings](/documentation/cloud/environment-reference#cloud-agents-trial).

## When something goes wrong

If a chat fails to load, OR3 retries automatically. Choose **Try again** to reload the messages yourself. You can open a new chat or fork even while the conversation list is refreshing.

If the connection drops while you send a follow-up, OR3 checks whether the message is queued or already sent before returning it to your draft. It never sends a message again on its own.

If a send is uncertain, choose **Check result**. A message still waiting in the queue stays there. If the connector has no record of it, OR3 puts the text and attachments back in your draft. After reconnecting, reopen the chat. If an edit is still open, choose **Save** or **Cancel** to finish it. Only saved changes survive a reload.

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
