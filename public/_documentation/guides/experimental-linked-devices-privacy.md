# What linked devices protect (experimental)

This page says what [linked devices](/documentation/guides/experimental-linked-devices) protect against, and what they don't.

**Nobody outside the project has reviewed this security.** It is experimental. Don't rely on it for anything you could not afford to have read or misused.

## The promise

A device that you allowed at your computer can read and send to the agents you gave it. The connection is encrypted from one end to the other. The computer running your agents decides what each device may do. Anything it does not recognise is refused.

## If someone else controls a part

| If someone else controls | They can | They cannot |
| --- | --- | --- |
| Your OR3 account, or the server's database and backups | See that a computer offered to link, for two minutes | Read agent chats, link a device, unlock sending, approve or run anything |
| The relay | See network addresses, when you talk and how much. Block the connection | Read, change or replay messages |
| A linked device someone picks up | Read your chats, unless **Also lock reading** is on | Send after it locks without your passkey or PIN |
| The OR3 website's own code, or a harmful plugin in it | Read chats open on a linked device, and send while it is unlocked. It could also mislead you | Link another device, install agents, change access, send while locked, approve without your passkey, or carry on after you remove the device |
| The OR3 server your Mac app shows in its window | Everything in your workspace there, and what you type into its pages. It learns that you use the Mac app | Read your agent chats or reach your agents unless you allowed that server, open files, or change the app. Its pages run apart from the app's own screens |
| Your computer, or the agent itself | Everything the agent can do | OR3 cannot protect you from this |

Whoever runs or breaks into the server that serves the website controls the website's code. That line is the price of using the normal web app. **Only link devices on an OR3 site you trust.** The Mac app carries its own screens for agents, installing, approving and linking. Your server's pages run in a separate view that has none of those rights, so a hacked website does not reach your Mac that way.

The app can also let those pages use your agents, like a linked device does. That is off by default until somebody outside the project has reviewed it. Only a development setting turns it on. The app then asks before it lets a server in. Saying yes gives that server's pages all connected agents: they can read your chats with them and send while unlocked. Approvals are still asked by the Mac app. See [chat in your workspace](/documentation/guides/experimental-mac-app#chat-in-your-workspace).

## What it does not protect against

- **Harmful software running under your account on the computer.** It can read what you can, and could pretend to be you.
- **What an agent writes.** Devices see agent messages as they are. A message may contain file paths or other private details.
- **Someone who can read your files on the computer.** The computer keeps its keys in a file, not in the Mac's Keychain. With that file they could copy the keys and guess a PIN without limit.
- **Restoring the whole OR3 folder from an old copy**, or a disk snapshot. It can bring back devices you removed and reset wrong PIN counts.
- **Permission given in other words.** While an approval is waiting, a linked device can't send a plain yes or no. That list is in English. An agent that treats other chat text as permission might accept it. It still can't press the approval.
- **A recording of your traffic plus a key stolen later.** It could show which device connected. Not what was said.

## How long the device stays unlocked

A device stays unlocked for 15 minutes after unlocking or sending unless you change **Lock after** on the computer. Anyone who can use that device during this time can send messages. Choose a shorter time on a shared device. Approving a request still requires a fresh passkey check on a remote device with approvals enabled.

## A message waiting on this device

Choosing **Send when it’s back** can save one encrypted message with its attachments in this browser. The browser holds the key with the link. This protects against copying just the message record. Anyone controlling the unlocked browser or the code your site serves could still use that key. Removing the link removes its queue. Clearing site data can also lose a queued message.

## Also worth knowing

- Your OR3 server learns that your account offered to link a computer. The server is also told a connection ID for the computer and for each open page, so the relay knows whom to let in. Those IDs give no access to anything.
- Removing a device ends its access right away. What it already saw can't be taken back.
- A passkey does not encrypt anything by itself. The computer checks it before it accepts a message.
- We wrote no cryptography of our own. The encryption uses the Noise protocol through the `snow` library, which has had no formal audit that we know of.
- If the computer's clock jumps by more than two minutes, sending fails until the device reconnects.

The technical design is in `packages/agent-link/SECURITY-DESIGN.md` in the source folder.
