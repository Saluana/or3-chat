# Link your device (experimental)

Use the agents on your computer from another device, in the ordinary OR3 web app. A laptop, a tablet or another computer all work the same way. There is no app to install on the other device.

**This is experimental.** The Mac app can't be downloaded yet. Nobody outside the project has reviewed the security. Read [what linked devices protect](/documentation/guides/experimental-linked-devices-privacy) first.

**Only link devices on an OR3 site you trust.**

## Before you start

- An OR3 site with accounts that runs this version of OR3. Its administrator opens **Features** in the admin area, turns on **Agents** under **Experimental** and [sets up a relay](#set-up-a-relay). Without a relay, **Link your device** doesn't appear.
- The same OR3 account on both devices.
- [OR3 for Mac](/documentation/guides/experimental-mac-app) with an agent connected, or the terminal connector ([see below](#without-the-mac-app)).
- On the Mac, the app uses that same site. To change it, press **⌘,** and choose **Sign in** or **Switch server**.

## Link

1. On the Mac, click the OR3 icon in the menu bar and choose **Link your device**. That opens **Your devices** and starts linking. If you already started, it shows the same link. If you are signed in to the app, that is all. Otherwise your browser opens a page on your OR3 site. Sign in if asked, then choose **Link your device** there too. Only do that if you just started this on your own computer. It says **This computer is ready to link.**
2. Scan the QR code with your phone if the Mac shows one, or open OR3 on your other device. Sign in to the same site and account. The QR code opens the linking page. Choose **Link your device** to begin. Without a QR code, open **Agents** on the other device and choose **Link your device** there. If OR3 can’t check for your computer, it tries again automatically. The OpenRouter welcome screen waits until you leave pairing.
3. Both show a six-digit code. Check that they match.
4. On the Mac, choose **Allow** in the macOS dialog. Choose **Cancel** if the codes differ, or if you didn't start this.

Start pairing within two minutes. Once the code appears, you have five minutes to approve it. If you switch apps or lose signal, return to the same browser tab. It reconnects with the same code. If you close or reload the tab, cancel, or run out of time, choose **Link your device** on the Mac again.

The new device can use every agent that is connected when you link it. Approvals are off. An agent you connect later is not shared until you tick it on the Mac.

If OR3 can’t check for your computer, it retries while the page is open. Check the connection on this device before restarting the link.

## Choose how to unlock

Choose how to unlock in the open agent chat, or in **Agents** if no chat is open. On a phone you can also do this in the sidebar.

- **Use a passkey.** Face ID, Touch ID, Windows Hello or a security key.
- **Use a PIN instead.** Six digits, entered twice. Easy ones are refused.

Passkeys need a site with a name, such as `https://chat.example.com` or `localhost`. They don't work on a number address.

Already using a PIN? On the linked device, open an agent chat’s settings and choose **Connection → Use a passkey**. Enter your PIN, confirm the change on the computer, then choose **Create passkey** on your device. This keeps your link. Approvals stay off until you enable them separately.

## Locked and unlocked

You can read your chats without unlocking. **Stop** always works. Search is limited to agents shared with this device.

Sending needs an unlock. So do new chats, answering questions, changing the model, editing the queue and renaming or deleting a chat. When the device is locked, the message box becomes the unlock button. Your draft stays.

On the Mac, choose **Agents on this Mac → Your devices**. Select the device and set **Lock after** to 15 minutes (the default), 30 minutes, 1 hour, 6 hours, 12 hours or 24 hours. Each device has its own timer, including this Mac.

Each send restarts the timer. Shortening the period takes effect immediately. A longer period starts at the next unlock. Reloading the page keeps the timer running. Restarting OR3 on the computer locks it.

Turn on **Also lock reading** for a device to ask for the unlock before any chat is shown. Chats then also leave the screen when the timer runs out, even while the computer is away.

## Blocked

Five wrong PINs in a row block that device. On the Mac, open **Your devices** and choose **Allow again** beside the blocked device. The device then chooses a new way to unlock. No chats are deleted.

## Approvals

A linked device can't approve what an agent asks to do, unless you turn it on.

1. On the Mac, open **Agents on this Mac → Your devices**, then choose the device.
2. Turn on **Approvals from this device** and confirm in the dialog.

Each approval then shows the exact action and asks for your passkey again. A PIN is never enough. Without a passkey, or with approvals off, answer on the computer.

Typing "yes" or "no" on a linked device does not get around this. Commands that change what an agent may do are refused.

Connecting, renaming, pausing or disconnecting agents, installing them, signing them in, changing their permissions or working folder, and linking or removing devices can only be done on the computer.

## Open an agent on the Mac

With your device unlocked and the Mac online, open a shared agent’s chat settings and choose **Open on Mac** if available. The app or dashboard opens on the Mac. The link and sign-in stay there. For Hermes, this shortcut requires the Mac app for Hermes.

## When the computer is away

- **Office Mac is asleep** (with your computer's name) means the Mac app said so before it slept.
- **Can't reach Office Mac** means OR3 doesn't know why. It shows the last contact time when it has one.

- **Office Mac uses another OR3 server now** means someone switched servers in the Mac app. The device connects again when the Mac switches back.
- **This page can't reach Office Mac any more** means the site moved to another relay while the page was open. Copy anything you haven't sent, then choose **Reload**.

Look above the message box for the connection status. If no agent chat is open, check **Agents** in the sidebar. Chats you already opened in that tab stay readable, unless reading locks too. The rest waits until the computer is back.

Write a message and choose **Send when it's back** to hold one message. A preview above the message box shows which message is waiting. Only one chat can hold a message offline at a time. In another chat, **View message** takes you back to it. Wait for **Queued on this device** before closing the tab. OR3 saves the message and attachments encrypted on this device for this workspace and link. If it says **Keep this tab open**, the message can only wait in this tab.

Reopen the same workspace and unlock to deliver it once the computer and agent are ready. A single connector restart keeps the message waiting for your next unlock. If the connector restarted more than once, the message is over 24 hours old or the destination has changed, review the draft before sending. If delivery can’t be confirmed, OR3 keeps the message on this device. Check the chat first. Choose **Cancel** to return the message to your draft. Nothing is held unless you choose it. Commands that need a yes from you, such as `/undo`, can't wait.

OR3 never sends a message twice on its own. If a connection drops while sending, check the result before you send again.

## Remove a device

On the Mac, **Your devices** on the agents page lists your devices and when each was last used. Click a device row to change its permissions and choose which agents to share.

- **Remove**, under the device, ends its access right away. What it already saw can't be taken back.
- **Stop all access** ends every device at once. It works even when the OR3 server is down.

A link belongs to the account that made it. If someone else signs in to OR3 in that browser, they can't use it and it is removed there. Link again after you sign back in.

A lost device, cleared browser data or a lost passkey means linking again. There is no recovery code.

## Without the Mac app

The terminal connector can link too. This is mainly for development, because of where the linking page lives.

1. Run your OR3 development server with accounts on `http://127.0.0.1:3000`, and start the connector. See [Experimental Agent Chat](/documentation/guides/experimental-agent-chat).
2. Open an agent chat on that page. Choose the chat's settings, then **Connection**, then **Devices**, then **Link your device**.
3. Choose **Open linking page** and sign in.
4. On the other device, open the same OR3 server and continue from step 2 under [Link](#link). A server that listens only on `127.0.0.1` can be reached only from the same computer, for example from another browser at `http://localhost:3000`.
5. When both show a code, run this in a new terminal on the computer:

```sh
cd packages/agent-connector
node dist/cli.js allow
```

Type the six numbers your device shows, or press Return to refuse. The installed command is `or3-agent-connector allow`. If you set `OR3_AGENT_DATA_DIR` for the connector, set it here too.

Turning on approvals asks in the same way. `node dist/cli.js stop-remote` removes every linked device.

## Set up a relay

This part is for whoever runs the OR3 site.

A linked device and the computer meet through a relay, which only passes sealed traffic along. It needs a small Linux server of its own with Docker, a name such as `relay.example.com`, and ports 80 and 443.

1. In the admin area, open **Features**. Under **Agents from other devices**, choose **Set up**.
2. Enter the relay's name, without a port, and your email. OR3 downloads a folder with everything filled in. It holds a secret, so keep it private.
3. Copy the folder to the relay's server and run `docker compose up -d` in it.
4. Choose **Check and activate**. When the relay works, linking is on. Nothing has to be restarted.

If the check fails, OR3 explains what to fix. To correct the address or replace a lost folder, choose **Edit or download again**, then **Download new folder**. This replaces the setup secret. Copy the new folder to the relay server and repeat steps 3 and 4. Later, the same page shows **Working** only when the relay really lets devices in. **Change** moves to another relay without breaking any link, and the old one keeps working until the new one has passed. Pages that were open have to be reloaded. **Turn off** hides linking again. Devices stay linked and connect again once it is back on.

Without a relay, OR3 shows nothing about linking, and the agents on a Mac work as before.

The free public relays of the iroh project are for development only. You have to ask for them by name, with the settings under [Linked devices](/documentation/cloud/environment-reference#linked-devices-experimental). The file `deploy/agent-relay/README.md` in the source folder has the details, including a relay behind a web server you already have.
