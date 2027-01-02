# Linked devices: security design

For someone reviewing it from outside. Every claim names the file to check. Tests are listed at the end.

**The promise.** A device that a person allowed at the computer can read and send to the agents it was given. Nobody else can: not the relay, not OR3's server, not someone on the network, not a stolen device that is locked. Anything unknown is refused.

**Not covered.** Malware running as the same user on the computer. A hacked OR3 web page: it can read what the page shows, use the unlocked time and call the keys, though it can't copy the keys or approve without the person's passkey.

## Library and suites

Noise from [snow](https://github.com/mcginty/snow) 0.10.3, compiled once to WebAssembly and used by both ends (`iroh-web/`, with a reproducible build). It is maintained, implements the published patterns, and one build means both ends agree. We wrote no cryptography ourselves. SHA-256, AES-GCM, Ed25519 and P-256 come from Web Crypto and Node, scrypt from Node, passkeys from `@simplewebauthn/server` 14.2.1. snow has had no formal audit that we know of.

| When | Suite, fixed in `secure/noise.ts` | Why |
| --- | --- | --- |
| Linking | `Noise_XX_25519_ChaChaPoly_SHA256` | Neither side knows the other yet. The code proves there is nobody in between. |
| Every connection after | `Noise_IK_25519_ChaChaPoly_SHA256` | The device knows the computer's key and refuses any other. |

The first message starts with two plain bytes, version (1) and purpose (1 link, 2 connect). The prologue is `or3-agent-link/1/<link|connect>/<provider>`, so changing either byte, or moving a handshake to another provider, makes it fail. There is no negotiation. In IK the computer waits for one sealed message before it treats the device as present, because a recorded first message can be played again.

Handshakes must finish in 15 seconds. The computer keeps at most 16 unfinished, and closes the rest. The Mac app's own window is counted apart, so strangers can't keep it out. Afterwards one changed, missing, repeated or swapped message ends the connection (`secure/channel.ts`).

## Keys

| Key | Where | Protected by |
| --- | --- | --- |
| Computer's channel key (X25519) | connector database, `host_keys` | AES-GCM with `owner.key`, a 0600 file in the same private folder |
| Computer's iroh key (Ed25519) | same, separate record | same. It only gives an address. Trust never rests on it. |
| Device's reading key (X25519) | IndexedDB | sealed with a non-extractable AES-GCM key. Its bytes are in page memory during a handshake, then overwritten. |
| Device's sending key | IndexedDB | non-extractable. Ed25519 where the browser can make, store and use one, otherwise P-256 |
| Passkey | the device's own authenticator | the computer keeps the public half and the counter |
| PIN | never kept | scrypt (N=2^15, r=8, p=1), 16 random bytes of salt |

## Linking (`contract/linking.ts`, `remote/linking.ts`, `secure/linked-access.ts`)

1. The person presses **Link your device** at the computer. It opens one offer: 128 random bits, two minutes, one try. OR3's server passes offers between browsers of the same account, and is not trusted with anything more. The page that hands an offer to OR3 does so only after a press, so a link from someone else can't put their computer in front of this person's devices unseen.
2. XX handshake. Its last message carries the page's origin, sealed, so the origin is part of the handshake hash `h`. It must be https, or localhost.
3. Device sends the offer id, its name and its sending key.
4. Computer sends `SHA-256(["or3-agent-link/1/commit", h, hostNonce])`.
5. Device sends `deviceNonce`. Only then does the computer reveal `hostNonce`, and the device checks it.
6. Both show the first 64 bits of `SHA-256(["or3-agent-link/1/code", h, hostNonce, deviceNonce, offerId, name, algorithm, sendingKey])`, modulo 1,000,000, as "482 913". (Lists are JSON, so parts can't run together.)
7. The computer asks in a dialog drawn by the Mac app, which no web page can answer. Without the Mac app, someone types the code in a terminal on that computer.

Once the code appears, the Mac holds the decision for up to five minutes. After transport loss, the same tab can perform a fresh XX handshake and send `link.resume` inside the channel. It verifies the original host key first. The Mac checks the device key, origin, original handshake hash and offer ID. A resume cannot change the name, signing key, code or deadline. A lost successful response can only return the same device ID while that grant is still present. Explicit cancellation ends a pending attempt.

The device keeps who was signed in to OR3 with the link. Another account there can't use it, and it is deleted once that account opens agents. If the account changes while linking, nothing is saved. This keeps people who share a browser apart. It is no defence against the server's own code.

Someone in the middle has two different `h`, and must commit before seeing the other number. That leaves one guess in a million for each offer, and every guess needs a person to start one.

An offline draft can be delivered after a fresh unlock when the same host reports that the same binding restarted once. The connector records `restartedFrom` for that transition and clears it on pause, disconnect or another offline transition. Delivery uses the current host and binding generations. Previously dispatched requests and approvals cannot use the draft marker.

## Unlocking (`remote/device-lock.ts`)

Reading needs a linked device, or an unlocked one if the person chose that. Sending needs an unlocked one. The host selects 15 minutes (default), 30 minutes, 1, 6, 12 or 24 hours per device. A shorter period applies immediately, and increasing it requires another unlock. The time since unlock or the last send is measured at the computer by both the wall clock and a clock that never goes back. It is kept in memory per device, so it survives a reload and ends when the connector restarts.

The page counts the time down as well. With **Also lock reading** on, an open chat leaves the screen when the time is up, even with the computer out of reach. That depends on the page's own code. The computer refuses to send anything in either case.

- **Passkey.** Site and origin were fixed at linking. User verification is required. Challenges are random, single use, last 60 seconds and belong to one connection. The time is checked before and after verifying, so a slow answer doesn't count. A counter of 0 is accepted for synced passkeys. Any other must rise.
- **PIN.** Six digits, obvious ones refused. The try is written to disk before it is checked. Five wrong in a row blocks the device, across connections and restarts, until **Allow again** at the computer, which also asks for a new PIN.

## Sending and approving (`remote/signed-send.ts`, `contract/access.ts`)

Every send is signed, on top of the channel: `["or3-agent-link/1/send", hostKey, deviceId, hostGeneration, bindingGeneration, deviceGeneration, nonce, time, SHA-256 of method, path and body]`. The time must be within two minutes and each nonce works once. Used nonces are on disk, with a floor so that setting the clock back revives none.

Approving needs all of these: the device's own switch (off at first, turned on by a dialog at the computer), a passkey, a new challenge answered for this exact request (option, action, target), and the signature. A PIN can never approve. Stopping an agent needs no signature or unlocking. While an approval waits, a bare "yes" or "no" is refused on every route that carries text. Commands that change permissions always are.

Answers and events for a device go through an allow-list (`remote/device-view.ts`). Paths, accounts, the computer's id, other devices and agents that aren't shared are left out. What an agent itself writes is not altered, so paths in its messages are visible.

## The Mac app's workspace window (`providers/this-mac`, `remote/mac-questions.ts`, `desktop/src/workspace.m`)

Off by default (`workspaceAgents`) until somebody outside the project has reviewed it. The app shows the OR3 server's own pages in a second web view. That view shares nothing with the one that has the app's bridge: its own scripts, message handler and data store, one store for each server.

When it is on, the page is a linked device like any other. It uses the same handshake, signed sends, allow-list and limits. What differs:

- **The pipe** goes through the shell and the connector's private socket instead of a relay. The shell takes messages only from the top frame at exactly the chosen address, and it tells the connector that address. A page that claims another origin in the handshake is refused.
- **Linking** has no code, because both ends are this Mac. The shell asks **Connect your local agents?** only when the foreground workspace matches the active, pinned server the app manages. For other servers, including manually entered loopback addresses, the prompt names the server. A new yes for the same address replaces the one before it.
- **Unlocking and approving** ask macOS for Touch ID or the Mac's password. On a Mac without a password it is a plain dialog. An approval first shows the whole action. One longer than 3,000 characters has to be answered on the app's own screens.
- The connector and native shell supply the prompt text. A question appears only while that page is in front, one at a time, and three refusals in a row mean a minute of silence. A page can start a question but not answer it.

Signing in uses `ASWebAuthenticationSession` with PKCE (S256) and a random state. The one-minute code works once, only at the address where the person agreed, and not after a new password if the sign-in provider reports one (`appSessionVersion`), and the page's own session is separate from the browser's.

## Taking it back

Removing a device, changing it, pausing, switching access off and **Stop all** end live connections at once. Each is committed to disk first. A device's revision is also in a separate sealed file (`authority.fence`), so a database restored from before a change can't bring that device back.

In the Mac app each link also belongs to the OR3 server it was made through. Switching to another one ends the others' connections, and they come back when the Mac switches back.

A relay may admit devices only while it is the one in use. One being set up or turned off can only answer the admin's own check.

Limits: 32 devices, 8 connections for each, 64 KiB messages.

## Known gaps

- **Restoring the whole folder** (database, fence and key together) can't be noticed. It would bring back removed devices and old PIN counts. So would a disk snapshot.
- **`owner.key` is a file**, not in the Keychain. Someone who can read the person's files can read the computer's keys and try all million PINs offline.
- **A passkey does not wrap the sending key.** The computer enforces the lock. Doing it with PRF as well was left out because support varies and a lost passkey would lock people out.
- **Overwriting keys in JavaScript is best effort.** The engine or WebAssembly may hold copies.
- **"Only yes or no" is a list of English words.** Another language gets through as an ordinary message. It can't press the approval, but an agent that reads chat text as permission might accept it.
- **The terminal's Allow** needs a terminal and the code, which stops pages and devices. A program running as the same user could fake a terminal.
- **The server behind the workspace window** is trusted like any website the person links on. While unlocked its code can read and send, and it can choose when to ask. It can't approve without macOS showing the action.
- **The relay sees** both addresses, when they talk and how much. OR3's server sees who opens offers. With OR3's own relay it is also told each computer's and each open page's iroh ID, so it can say who may use the relay. Those IDs give no access.
- **A computer clock that jumps** more than two minutes makes sends fail until the device reconnects.
- **The first IK message has no forward secrecy.** It holds only the device's public key. Someone who later steals the computer's channel key could learn from a recording which device connected, but not what was said.

## Tests

`agent-connector/test/core/linked-attacks.test.ts` tries each attack above. `linked-devices.test.ts` covers ordinary use and `agent-link/test/secure.test.ts` the pieces. `agent-connector/test/browser/linked.mjs` runs real browsers over iroh. `agent-connector/test/core/linked-window.test.ts` and `desktop/test/workspace.mjs` cover the workspace window, the second with pages that try to get out of it. `iroh-web/test/vectors.mjs` checks snow against published Noise vectors.
