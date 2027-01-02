# OR3 for Mac (experimental)

OR3 for Mac is OR3 Chat in a window of its own, and it can also chat with the AI agents on your Mac. No Terminal needed. Sign in and it shows your OR3 workspace, with your chats, plugins and settings.

**This is experimental.** The app can't be downloaded yet. For now you build it from the source code. Nobody outside the project has reviewed its security.

## Install

You need an Apple silicon Mac with macOS 14 or newer.

To build it, you need Xcode 26 or newer, Node 24, npm, Rust and the project's installed dependencies. From the OR3 Chat source folder:

```sh
desktop/build.sh
open desktop/dist/OR3.app
```

The build also makes `desktop/dist/OR3.dmg`. The file `desktop/README.md` in the source folder has the details. A build you make yourself is for your own Mac. It is not signed for sharing.

## Sign in, or don't

The app opens on the login page until you sign in or choose to do without. After that it always opens on your chats.

- **Sign in to OR3** opens `https://or3.chat` in your browser. Sign in there as usual, with whatever that site offers, then choose **Open OR3 on this Mac**. Allow the browser to open OR3 to finish signing in. If the app doesn’t open, start sign-in again from the Mac app.
- **Use without an account** goes straight to a new chat. To sign in later, choose the account button at the bottom left, then **Sign in**. In a narrow window, choose **More** → **Sign in**.
- **Use your own server** is for people who run their own OR3, or use one that somebody else runs. See [below](#use-your-own-server).

Once you are signed in, the window shows your workspace, straight from the server. It is the same OR3 you have in the browser. Signing out in the browser doesn't sign the app out.

**View** in the menu bar switches between your server and **Agents on this Mac**, and **Reload** loads the page again.

If your server can't be reached, the app says so. Choose **Open agents on this Mac** there to keep using your agents and their chats on this Mac. Choosing local agents stops an outstanding retry from opening the server.

## Chat without an account

**Use without an account** is separate from your signed-in workspace. Your chats there stay in the app on this Mac and are not synced. Signing in doesn't move them to your account. To see them again while you are signed in, press **⌘,** and choose **Chats without an account**.

## Connect OpenRouter

This works the same way to start with, whether you are signed in or not. Choose **Connect with OpenRouter**. If macOS asks whether OR3 may use `openrouter.ai` to sign in, choose **Continue**. Your normal browser opens. Agree there, and the app comes back to the front and finishes connecting. You don't need to sign in to OR3 again.

- **Signed in:** the app returns to the workspace where you started. Your OR3 server finishes the connection and stores the key for your account, as it does on the web. If you left the browser open or got stuck, choose **Cancel OpenRouter sign-in** in the Mac app, then **Try again**.
- **Without an account:** the key is saved in the app on this Mac. If you closed the browser page, choose **Open the browser again** or **Cancel**. You can also choose **Use an existing API key**.

## Use your own server

Choose **Use your own server** on the Mac app’s login page. If OR3 opens a saved server such as or3.chat, choose **Settings → Switch server** or press **⌘3** (**View → Switch Server**). Both paths show the local options, even when the saved server is asking you to sign in. You can leave that server in place while you choose.

### Create a server on this Mac

Under **On this Mac**, choose **Create local server**. If macOS asks, allow OR3 to use Keychain. The app creates an owner account and opens your workspace. It includes everything you need to run the server, including SQLite and Basic Auth. You don't need Docker or a terminal.

This server accepts connections only on this Mac. Closing the window leaves it running in the menu bar. **Quit OR3** stops it. When you reopen OR3, the app restarts the selected server. If you signed out, choose **Sign in as owner** and confirm. If you changed the owner password, choose **Sign in with password** and enter the owner email and your current password. OR3 also shows this form if automatic sign-in fails because the original password changed.

**Remove** signs you out and keeps the local server. To return after switching away, press **⌘3** and choose **Start local server**. Your data lives in `~/Library/Application Support/OR3/Server`. Keep the matching **OR3 local server** key in Keychain. Losing the key can lock you out of your data. If startup fails, check Keychain access and quit any other copy of OR3 before trying again.

### Manage your local server

Press **⌘,** while using the server you created on this Mac. The **Local server** section shows its status and address. **Copy URL** sits beside **Switch server** and briefly shows **Copied** after it copies the local HTTPS address. Other browsers may show a certificate warning because OR3 verifies the certificate inside the app.

Expand **Server and backups** to see the controls directly below the server. Press **Escape** from those controls to collapse the list. The **Preferences** group below it controls startup, agent shortcuts, updates and notifications.

- Choose **Account credentials** and authenticate with macOS to see or copy the original owner email and password, plus the separate admin username and password. Later password changes won’t appear here. The sheet closes after a minute or when you leave OR3. OR3 clears a copied credential after a minute if the clipboard hasn’t changed.
- Choose **Admin dashboard** and authenticate with macOS. The dashboard opens in a separate window with its own admin session.
- Choose **Restart** or **Stop server**. Start it again in Settings or relaunch OR3.
- Choose **Remove** at the bottom to sign out and keep the server files.

**Back up** briefly stops the server and saves its files, databases and settings in an encrypted `.or3backup` file. Choose a new filename. Keep the original installation and its Keychain key. This backup excludes unsynced changes and the separate agent connector.

**Restore** can recover a missing or damaged database if the original server folder, `server.json` and Keychain key are intact. If the server won’t start, open **Mac Settings** with **⌘,** and expand **Server and backups**.

Let changes sync before restoring. OR3 checks the replacement and keeps the previous server folder. Once the restore succeeds, OR3 clears the local workspace cache, including unsynced changes. If prompted, sign in with the password you used when you made the backup. After an interruption, OR3 rolls back an unfinished replacement or finishes clearing the cache for a completed restore before reopening the workspace.

### Reach your Mac from another device

Remote access is an opt-in preview. It appears in builds connected to an OR3 remote access service. You need a paid OR3 account to host a Mac. Keep the local server running and the Mac awake.

1. Open **Settings → Remote access**. Choose **Enable remote access**, confirm with macOS and approve the connection in your OR3 account.
2. Wait for **Private**. Scan the QR code on your phone and sign in with the same OR3 account. For a browser on the same Mac, choose **Pair a device** and leave the QR code open. The browser checks automatically. If the code expires, choose **Pair a device** again. Finish sign-in in the same tab. Keep existing devices unless the browser reports that its pairing is invalid or blocked.
3. Check that the digits match on both screens before choosing **Allow** on the Mac. Create a passkey or choose a six-digit PIN on your device. Before saving a PIN, you can still choose **Create passkey** on a supported device.

OR3 generates your address automatically. To choose a name, open **Settings → Account → Remote access** on the web, or choose **Custom address** in the Mac’s remote access settings. Sign in with the paid account you’ll use on the Mac. You can reserve a name from your phone before connecting the Mac.

Enter 3–32 letters or digits, with optional single hyphens between them. Check the full address and choose **Claim address**. Each account gets one name. Use **Copy link** for the active custom address or the copy button beside the original address. Both addresses open the same workspace. **Use automatic address** turns the custom link off and keeps the name reserved for you. You can turn it back on later. Staging and production have separate names.

Workspace links use **or3.net**. Sign in and manage your account on **or3.chat**. If you used the earlier preview, reconnect your Mac in **Settings → Remote access** and pair your devices again using the new link.

The custom address stays in the browser while you work. Each address has its own sign-in and device pairing. Turning off the custom address leaves the original address and its pairings in place. Once connected, you can copy the new link immediately on the web. The Mac’s QR code, **Copy remote link** and new invitation links update within two minutes while connected.

If two devices have the same name, **Your devices** shows the address under each name. Check the address before removing a pairing. Removing one pairing leaves the other in place.

After **Allow**, the Mac shows pairing progress until your device appears under **Your devices**. On refresh, OR3 reconnects to your Mac in the background before showing your chats. A thin progress bar appears if it takes a moment. If the first page takes a while after unlocking, choose **Reload workspace** when it appears. You can keep the pairing.

In the remote browser, choose **Connect with OpenRouter** and authorize in the same tab. Unlock the workspace again if asked. The Mac saves the key for your account. Only connect to a Mac you trust.

Remote chat uses the chat limits set on your Mac. To use a plugin tool in a model reply, open the chat on the Mac. Your tool selections stay saved. Members’ uploads and downloads share a speed limit to leave room for chat.

Use the Mac app itself to open local agents. Changes to unrelated AI preferences leave the Mac’s Agents setting alone.

Both copy actions show **Copied** when the clipboard is ready. **Copy remote link** copies your HTTPS address. The address stays the same while the Mac sleeps. Wake the Mac and reopen OR3 before retrying. A sleeping Mac alone doesn’t require pairing again. **Copy local URL** works only on this Mac. Switching servers, closing the lid or quitting OR3 interrupts remote access. With **Keep awake on power** enabled, leave the lid open, OR3 running and the charger connected. Keep the tab open if a download stops. For files up to 16 MiB, OR3 can resume from the last received byte after it reconnects and checks that the file is unchanged. If a reply stops, let the workspace reconnect and check the chat before sending again.

You can use **My plugins** and change workspace model settings remotely. Portable plugins run in isolation with the permissions granted on your Mac. On an **or3.net** workspace, trusted V2 plugins are available to the Mac owner by default. They can read chats and act as the signed-in person. Everyone requires closed or invite-only registration. Open **Admin → Plugins → Whole site → Remote access** on your Mac to change who can use them. Installation and grant review stay on the Mac.

Remote access opens your original personal workspace. If another workspace is active or someone else belongs to that workspace, remote access is unavailable. Return to your original personal workspace on the Mac and choose **Try again** on your device once you’re its only member. Preferences and plugin permissions stay on each device.

If your OR3 sign-in expires, sign in again with the same account. Your device stays paired. If the Mac asks you to pair again after an owner password change, choose **Forget this device** to clear its saved link, then pair it again.

#### Invite someone

When sharing is available, choose **Invite people** and confirm **Enable sharing**. The sign-in page becomes public. Enter an email address in the invitation form and send that person the invitation link. New invitations expire after 72 hours by default.

Members use a password on your server. Each gets a separate workspace and supplies their own model keys. They don’t need a paid plan or an OR3 Cloud account. Only join a Mac you trust with your chats, files and keys. Remote access does not provide the Mac’s agent controls or admin dashboard.

The preview supports up to 32 member accounts and 1 GiB of files per member. Keep more than 2 GiB free on the Mac to enable sharing and let members save changes.

**Admin dashboard → Registration** starts in **Invite only** each time you enable sharing. **Registration closed** blocks new accounts. Choosing **Open registration** and confirming lets anyone with the link create an account. Existing members can still sign in with registration closed.

If a shared link opens **Private workspace**, the Mac may be asleep. Once the host wakes it and turns on sharing, choose **Check for member access**. OR3 also checks when you return to the tab or come back online.

If the connection drops while you create an account or change your password, try **Sign in instead** with your current password. This works if the Mac finished setting up access. If it saved your password but access is incomplete, ask the host for a new invitation and open it with your current password. If the original invitation is still valid, **Use invitation** returns to that form.

Choose **Make private** to disconnect members and invalidate outstanding remote invitations. You can do this while the Mac is offline. Members’ accounts and files stay on the Mac.

After restoring a backup, enable remote access again, pair your devices and issue new invitations. Returning members open the new invitation, enter their password from the time of the backup and choose a different password. This signs them out of their other sessions.

#### Disconnect a device

Choose **Remove** next to a device in **Remote access**, or **Turn off remote access** to disconnect everyone. If you lose the Mac, open **Account → Remote access** on the official OR3 site and choose **Disconnect Mac**. An existing connection may take up to five minutes to close. Your local files stay on the Mac.

### Connect to an existing server

If your server appears under **On this Mac**, select its address to sign in. If you just started it, use **Refresh local servers**. You can also type an address such as `chat.example.com` and choose **Continue**. The app checks that OR3 answers at the address you chose, then opens it in your browser to sign in.

The app looks for OR3 on `127.0.0.1` at ports 3000, 3001, 3002 and 3100. For a different port or an older server, enter the address yourself, including the port, for example `127.0.0.1:3200`.

The address must use HTTPS with a certificate your Mac trusts. Only `localhost` and `127.0.0.1` may do without. If the address leads to another one, the app shows where and asks before it uses it.

Whoever runs the server can see everything in your workspace there, the same as in a browser. **Only use a server you trust.** What it could learn about your agents is on [What linked devices protect](/documentation/guides/experimental-linked-devices-privacy).

Each server keeps its own sign-in and data in the app. **Settings**, then **Switch server**, uses another one. To stop a switch in progress, choose **Back** or close the server panel. OR3 keeps the current server and leaves any separate OpenRouter connection in progress. **Remove** forgets a server and deletes what its pages kept on this Mac. Your agents and your account on the server are not touched.

An older OR3 server works too. The app then shows its ordinary sign-in page instead of opening your browser.

## Connect an agent

Open **Agents** in the sidebar.

- Choose **Add agent** for your first agent. After that, choose **+ Agent** beside **Home** to add another.
- The settings icon opens the agents page, with the agents on this Mac. **Your devices**, where you [link another device](/documentation/guides/experimental-linked-devices), is below them when your server has a relay.

Without an account, that page is in the dashboard, over your chats. Signed in, it opens over your chats too. It uses the same dark or light mode and theme as the workspace behind it. Close it, press Esc or click beside it to go back. **Agents on this Mac** in the **View** menu (**⌘2**) and in the menu bar item open it too. While using agents inside your server's pages is off, which is the default, **Agents** in the sidebar opens it. With it on, see [Chat in your workspace](#chat-in-your-workspace).

When both sources are available, **Add agent** lists local and cloud agents together. Choose **On this Mac** or **Cloud** to filter the list, or **All** to see both. Select a new local agent to review its access and folder before choosing **Install** or **Connect**. In a signed-in workspace, **Agents on this Mac** opens the Mac panel for local setup.

Without an account, select **ChatGPT Dot**, **Muse** or **Grok Bot** for setup steps. Connecting one requires signing in to a server that supports it.

When you open OR3, it tries to reconnect your offline agents. You can also choose **Reconnect** to start a stopped Hermes or Codex process or a local OpenClaw gateway with the OR3 plugin. Paused agents stay paused until you resume them.

If OpenClaw shows **Plugin update available**, choose **… → Update plugin** on its row. If you haven’t connected it yet, choose **Update**. OR3 backs up your OpenClaw settings before updating the plugin.

Open a connected agent’s **…** menu or open its chat settings to choose **Open Hermes**, **Open Codex** or **Open OpenClaw** when available. OR3 opens the app or its dashboard on the Mac. If you use the Hermes command-line version, **Open Hermes** opens its settings dashboard in your browser. A dashboard started by OR3 closes when you quit OR3.

Codex, Hermes and OpenClaw each have a row. Each agent you connect gets its own row. A badge at the bottom right of the larger picture identifies the program. If you rename OpenClaw to **strawbz**, the line below says **OpenClaw · Connected** while it’s online. With the default name it just says **Connected**.

- **Connect** links the agent and opens a chat with it. Later, click the connected agent’s row to return to its chat. Signed in, see [where the chat opens](#chat-in-your-workspace).
- **Sign in** opens the agent's own sign-in, or shows a command to run. If **Copy command** fails, select the command and press **⌘C**. OR3 never sees your password.
- **Set up** shows steps to do yourself.

If a row says **3 agents**, **Connect** opens a list. Tap the agent you want to connect and open its chat. Choose **Select multiple** to pick a few, or **Add all** for the whole list. Agents you make later are not added for you. A line such as **2 more in OpenClaw** offers them, with **Add** beside it.

To link another device, choose **Your devices → Link device** in the **Agents** panel.

An agent keeps its own account and the same access to files, commands and the network that it already has. Choose **… → Agent details** to review that access before connecting. For a connected agent, the menu also offers **Rename agent**, **Change bird** and **Disconnect**.

To rename an agent, choose **… → Rename agent** on its row, type a name and choose **Save**. The new name is used in all of its chats and on your linked devices. The chats keep their own titles. In your workspace, you can also select the pencil at the top of the agent’s chat settings. When you’re signed in, it opens the name here, and the app brings you back when you’re done.

You can also choose **Change bird** in chat settings while signed in. Pick a preset, choose **Hatch** to preview a new bird, or select **Default** to restore the original. [How hatching works](/documentation/guides/experimental-agent-chat#change-an-agents-bird).

## Chat in your workspace

Servers created by OR3 for Mac enable workspace Agents by default. Open **Agents** and click a connected agent to chat in your workspace. On wider panels, hovering over the row or focusing it with the keyboard shows a chat hint. If your workspace has Agents off, select **Turn on Agents** when prompted to continue into the chat. **Cancel** leaves the setting unchanged. If the server administrator disabled Agents, enable them in the admin dashboard first. Other servers still require the development setting `workspaceAgents` described in `desktop/README.md`.

With it on and signed in:

1. Choose **Agents** in the sidebar. Before anything is linked, the Mac app shows the agents it found on this Mac, on its own screen that your server can't read. If your server also offers hosted agents, you can choose the Mac's agents there.
2. If asked, choose **Turn on Agents**. Connect an agent or click the row of one you already connected. The first time you use the server started by OR3, choose **Connect agents** to give your local workspace access. For other servers, check the address in the prompt before choosing **Allow**.
3. The chat opens in the workspace you were in. With workspace tabs on, your document and other tabs stay open. Opening the same chat again goes back to its tab.

Saying yes covers **all connected agents** on this Mac, not only the one you opened. The pages from that server, including their plugins, can then read your chats with those agents and send to them while unlocked. Approvals are still asked by the Mac app, never by the web page. Only say yes to a server you trust.

When the setting is off, the Agents panel tells you before you choose a chat. After you select an agent, choose **Open chat without an account** to use the Mac app outside your workspace. If you decline workspace access or a connection fails, OR3 never switches to local chats automatically.

## Install an agent

If an agent is missing, the button says **Install**, **Update**, **Connect** or **Finish installing**. Before anything is installed, a macOS dialog says what it is, who it comes from and, where known, how large it is. Choose **Install** there, or **Cancel**. OR3 connects the agent once it is installed and signed in.

| Agent | What happens |
| --- | --- |
| **Codex** | If you already have a recent Codex, OR3 adds only what it needs to use it. If not, it installs both. They go into OR3's own folder. |
| **Hermes** | OR3 runs the official installer from Nous Research. It is about 1 GB to download. Each percentage tracks the current step. When the installer has no total, the bar shows activity instead. Hermes installs in its usual place, adds the `hermes` command and keeps itself up to date. If there is a Hermes folder OR3 didn't make, OR3 leaves it alone and opens the Hermes download page. |
| **OpenClaw** | Choose **Install**. On macOS 26.2 or newer, OR3 verifies and installs the OpenClaw app in Applications. On earlier supported Macs, OR3 installs a private copy and opens setup in your default browser. This gives that browser administrator access to local OpenClaw. If prompted, connect a provider. OR3 detects your sign-in and checks the connection automatically. If interrupted, choose **Finish installing**. OR3 reuses existing installations and backs up settings before adding its plugin, which may restart OpenClaw. |

If it fails, choose **Try again**.

## Close the window

Closing the window leaves your agents connected. The OR3 item in the menu bar shows **Ready**, **Working**, **Needs you** or **Paused**. Its menu has **Open OR3**, **Agents on this Mac**, **Link your device** when your server has a relay, **Pause** or **Resume**, and **Quit OR3**.

**Quit OR3** stops the agent connector. If an agent is working, the app asks first.

Open the menu bar item to see which chats need you and how long active chats have been running. Select a chat to open it. The Dock badge counts pending approvals and questions. Choose **New agent chat** to pick an agent and start fresh. Existing drafts stay in their chats.

Turn on **Agent notifications** in Settings to receive alerts. Select a notification to open the matching chat. If reading is locked, unlock in the sidebar to continue to that chat. OR3 skips alerts for the chat you're already viewing in the active window. Names are hidden by default and alerts leave out the reply text.

Choose **Agents on this Mac → Your devices**, then a device to change **Lock after**. The default is 15 minutes. [Linked devices](/documentation/guides/experimental-linked-devices#locked-and-unlocked) explains the choices.

## Files in Finder

Drag files onto the message box to attach them. In local agent chats in the bundled app, use **Show in Finder** for a confirmed project folder and **Quick Look** on supported attachments. The preview uses a private temporary copy. Closing it removes the copy. A crash can leave it in the Mac’s temporary folder.

**Recent Downloads** in the menu bar lists up to ten files saved during this session. You can preview or reveal them. **Clear Menu** keeps the files. The signed-in website has no access to these Finder controls.

## Settings

Press **⌘,**. Without an account you can also open the dashboard and choose **Mac app**. Signed in, the gear at the top of the **Agents** panel opens them too.

- **New agent chat from anywhere** works while OR3 runs, even with the window closed. Choose **⌥ Space**, **⌃⇧ Space** or **⌘⌥⇧A**. New setups start with **⌥ Space**. If another app uses that shortcut, choose a different one.
- **Agent notifications** is off by default. Turn it on for questions and approval requests. Muted chats stay quiet.
- **Notify me about replies** offers **Every reply**, **After 2 minutes** (the default) or **Never**. You can also include agent and chat names in notifications.
- **Start OR3 when you log in.** It starts in the menu bar, without opening its window.
- **Stay awake while an agent works.** The screen can still turn off. Closing the lid still puts the Mac to sleep.
- **Update automatically.** There are no published updates yet, so a build you make yourself does not update.

At the top, choose **Switch server** to connect elsewhere. For a server created by OR3 on this Mac, find **Remove** under **Server and backups**. For other servers, **Remove** is beside **Switch server**. Without an account it has **Sign in** and **Use your own server**. After **Remove** you are back on the login page. [Linked devices](/documentation/guides/experimental-linked-devices) use that same server.

## What stays on the Mac

- Agent chats are kept in `~/.or3/agent-connector`. They are not synced to an OR3 account or server, also when you are signed in.
- By default, the window that shows your server's pages can't read your agent chats. Using agents inside those pages stays off until somebody outside the project has reviewed it. A test build or development setting can turn it on, and then it still asks you first. See [Chat in your workspace](#chat-in-your-workspace).
- The chats are encrypted on disk. Anyone who can use your Mac account can still read them.
- What you send goes to the agent, and from there to the model provider the agent uses. Their terms and costs apply.
- Devices you link can read your agent chats over an encrypted connection. See [what linked devices protect](/documentation/guides/experimental-linked-devices-privacy).

To remove OR3, quit it and move the app to the Trash. Its folder, your agents, their sign-ins and your files stay where they are. To also delete what a server's pages kept, choose **Remove** in Settings first.
