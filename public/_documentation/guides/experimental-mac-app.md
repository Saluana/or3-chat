# OR3 for Mac (experimental)

OR3 for Mac finds the AI agents on your Mac and lets you chat with them. No Terminal needed. Sign in and the same window also shows your OR3 workspace, with your chats, plugins and settings.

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

The first time, the app asks how you want to use it.

- **Sign in to OR3** opens `https://or3.chat` in your browser. Sign in there as usual, with whatever that site offers, then choose **Open OR3 on this Mac**. If you are already signed in, that button is all there is.
- **Use without an account** goes straight to your agents. You can sign in later with **Sign in** at the top of the agent screen.
- **Use your own server** is for people who run their own OR3, or use one that somebody else runs. See [below](#use-your-own-server).

Once you are signed in, the window shows your workspace, straight from the server. It is the same OR3 you have in the browser. Signing out in the browser doesn't sign the app out.

**Agents** in the sidebar opens the agents on this Mac. **View** in the menu bar switches between your server and **Agents on this Mac**, and **Reload** loads the page again.

Chats you made without an account stay on the Mac's own screens. Signing in doesn't move them to your account.

If your server can't be reached, the app says so. Your agents and their chats on this Mac keep working.

## Use your own server

1. Choose **Use your own server** and type its address, such as `chat.example.com`.
2. The app checks that OR3 answers there, then opens it in your browser to sign in.

The address must use HTTPS with a certificate your Mac trusts. Only `localhost` may do without. If the address leads to another one, the app shows where and asks before it uses it.

Whoever runs the server can see everything in your workspace there, the same as in a browser. **Only use a server you trust.** What it could learn about your agents is on [What linked devices protect](/documentation/guides/experimental-linked-devices-privacy).

Each server keeps its own sign-in and data in the app. **Settings**, then **Switch server**, uses another one. **Remove** forgets a server and deletes what its pages kept on this Mac. Your agents and your account on the server are not touched.

An older OR3 server works too. The app then shows its ordinary sign-in page instead of opening your browser.

## Connect an agent

The agent screen says **Chat with the AI agents on this Mac**. It has a row for each of Codex, Hermes and OpenClaw, with one button on each row. Every agent you connect gets its own row.

- **Connect** links the agent. Choose **Open chat** to talk to it.
- **Sign in** opens the agent's own sign-in, or shows a command to run. OR3 never sees your password.
- **Set up** shows steps to do yourself.

If a row says **3 agents**, **Connect** opens a list. Untick any you don’t want, then choose **Add 3 agents**. Agents you make later are not added for you. A line such as **2 more in OpenClaw** offers them, with **Add** beside it.

An agent keeps its own account and the same access to files, commands and the network that it already has. Select the arrow on a row to see them before you connect.

Without an account, the app always opens on your agents. Choose **Chats** for ordinary OR3 chats. To go back, choose **Agents** in the sidebar, then **Manage agents**. To sign in from there, use the account button at the bottom left. They stay in the app on this Mac and are not synced. To connect OpenRouter there, choose **Use an existing API key**. The browser sign-in can't return to the app.

## Install an agent

If an agent is missing, the button says **Install**, **Update**, **Connect** or **Finish installing**. Before anything is installed, a macOS dialog says what it is, who it comes from and, where known, how large it is. Choose **Install** there, or **Cancel**.

| Agent | What happens |
| --- | --- |
| **Codex** | If you already have a recent Codex, OR3 adds only its small adapter. If not, it installs both. They come from npm and go into OR3's own folder. |
| **Hermes** | OR3 runs the official installer from Nous Research. It is about 1 GB to download. Hermes installs in its usual place, adds the `hermes` command and keeps itself up to date. If there is a Hermes folder OR3 didn't make, OR3 leaves it alone and opens the Hermes download page. |
| **OpenClaw** | If you don't have it, your browser opens OpenClaw's download page. Install it and finish its setup, and OR3 carries on. OR3 then adds its plugin, after backing up OpenClaw's settings. This may restart OpenClaw. |

If it fails, choose **Try again**.

## Close the window

Closing the window leaves your agents connected. The OR3 item in the menu bar shows **Ready**, **Working**, **Needs you** or **Paused**. Its menu has **Open OR3**, **Agents on this Mac**, **Link your device** when your server has a relay, **Pause** or **Resume**, and **Quit OR3**.

**Quit OR3** stops the agent connector. If an agent is working, the app asks first.

While OR3 is not in front, it tells you when an agent needs an answer, and when a reply that took more than two minutes is finished.

## Settings

Choose **Settings** at the top of the agent screen, or press **⌘,**.

- **Start OR3 when you log in.** It starts in the menu bar, without opening its window. OR3 also offers this once, after your first reply.
- **Stay awake while an agent works.** The screen can still turn off. Closing the lid still puts the Mac to sleep.
- **Update automatically.** There are no published updates yet, so a build you make yourself does not update.

At the top is the server you use, with **Switch server** and **Remove**, or **Sign in** when there is none. [Linked devices](/documentation/guides/experimental-linked-devices) use that same server.

## What stays on the Mac

- Agent chats are kept in `~/.or3/agent-connector`. They are not synced to an OR3 account or server, also when you are signed in.
- The window that shows your server's pages can't read your agent chats. Using agents inside those pages is built, but stays off until somebody outside the project has reviewed it.
- The chats are encrypted on disk. Anyone who can use your Mac account can still read them.
- What you send goes to the agent, and from there to the model provider the agent uses. Their terms and costs apply.
- Devices you link can read your agent chats over an encrypted connection. See [what linked devices protect](/documentation/guides/experimental-linked-devices-privacy).

To remove OR3, quit it and move the app to the Trash. Its folder, your agents, their sign-ins and your files stay where they are. To also delete what a server's pages kept, choose **Remove** in Settings first.
