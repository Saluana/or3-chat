# OR3 for Mac (experimental)

OR3 for Mac finds the AI agents on your Mac and lets you chat with them. No Terminal, and no OR3 account.

**This is experimental.** The app can't be downloaded yet. For now you build it from the source code. Nobody outside the project has reviewed its security.

## Install

You need an Apple silicon Mac with macOS 14 or newer.

To build it, you need Xcode, Node 24, npm, Rust and the project's installed dependencies. From the OR3 Chat source folder:

```sh
desktop/build.sh
open desktop/dist/OR3.app
```

The build also makes `desktop/dist/OR3.dmg`. The file `desktop/README.md` in the source folder has the details. A build you make yourself is for your own Mac. It is not signed for sharing.

## Connect an agent

The first screen says **Chat with the AI agents on this Mac**. It has one row for each of Codex, Hermes and OpenClaw, with one button on each row.

- **Connect** links the agent. Choose **Open chat** to talk to it.
- **Sign in** opens the agent's own sign-in, or shows a command to run. OR3 never sees your password.
- **Set up** shows steps to do yourself.

An agent keeps its own account and the same access to files, commands and the network that it already has. Select the arrow on a row to see them before you connect.

Choose **Chats** for your ordinary OR3 chats. To connect OpenRouter in the Mac app, choose **Use an existing API key**. The browser sign-in can't return to the app. Ordinary chats stay in the app on this Mac and are not synced.

## Install an agent

If an agent is missing, the button says **Install**, **Update**, **Connect** or **Finish installing**. Before anything is installed, a macOS dialog says what it is, who it comes from and, where known, how large it is. Choose **Install** there, or **Cancel**.

| Agent | What happens |
| --- | --- |
| **Codex** | If you already have a recent Codex, OR3 adds only its small adapter. If not, it installs both. They come from npm and go into OR3's own folder. |
| **Hermes** | OR3 runs the official installer from Nous Research. It is about 1 GB to download. Hermes installs in its usual place, adds the `hermes` command and keeps itself up to date. If there is a Hermes folder OR3 didn't make, OR3 leaves it alone and opens the Hermes download page. |
| **OpenClaw** | If you don't have it, your browser opens OpenClaw's download page. Install it and finish its setup, and OR3 carries on. OR3 then adds its plugin, after backing up OpenClaw's settings. This may restart OpenClaw. |

If it fails, choose **Try again**.

## Close the window

Closing the window leaves your agents connected. The OR3 item in the menu bar shows **Ready**, **Working**, **Needs you** or **Paused**. Its menu has **Open OR3**, **Link your device**, **Pause** or **Resume**, and **Quit OR3**.

**Quit OR3** stops the agent connector. If an agent is working, the app asks first.

While OR3 is not in front, it tells you when an agent needs an answer, and when a reply that took more than two minutes is finished.

## Settings

Choose **Settings** at the top of the first screen.

- **Start OR3 when you log in.** OR3 also offers this once, after your first reply.
- **Stay awake while an agent works.** The screen can still turn off. Closing the lid still puts the Mac to sleep.
- **Update automatically.** There are no published updates yet, so a build you make yourself does not update.
- **Advanced**, then **OR3 site.** The website your other devices use. It starts as `https://or3.chat`. Change it if you run your own OR3, before you [link a device](/documentation/guides/experimental-linked-devices).

## What stays on the Mac

- Agent chats are kept in `~/.or3/agent-connector`. They are not synced to an OR3 account or server.
- The chats are encrypted on disk. Anyone who can use your Mac account can still read them.
- What you send goes to the agent, and from there to the model provider the agent uses. Their terms and costs apply.
- Devices you link can read your agent chats over an encrypted connection. See [what linked devices protect](/documentation/guides/experimental-linked-devices-privacy).

To remove OR3, quit it and move the app to the Trash. Its folder, your agents, their sign-ins and your files stay where they are.
