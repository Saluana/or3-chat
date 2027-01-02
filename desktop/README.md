# OR3 for Mac

Apple Silicon, macOS 14 or newer. Double-click **OR3.app**. Use an agent's existing sign-in or choose **Install**. Closing the window leaves the connector in the menu bar. **Quit OR3** stops it.

The app opens on the login page, with **Sign in to OR3**, **Use without an account** and **Use your own server**. Once that is answered it opens on the chats. From a local chat, use the account menu to sign in, or choose **More** → **Sign in** in a narrow window. After signing in, the window shows that server's own pages. The default server is `https://or3.chat`. Without an account, chats use the bundled client and stay in this app's local WebKit store. Agents, linking and the app's settings are dashboard pages there. With a server they are a panel over its pages. The panel is the app's own view, so the server's page can neither read it nor draw on it. **Use without an account** and **Open agents on this Mac** are explicit choices. A signed-in workspace never falls back to the bundled client by itself.

When you choose **Use your own server** or refresh that list, the bundled login screen calls `localServers()`. The shell asks `/api/server-info` on 127.0.0.1 ports 3000, 3001, 3002 and 3100 in parallel. Each request has 1.5 seconds, with no cookies or redirects. Only an HTTP 200 JSON response with `or3: true` puts the address under **On this Mac**. Choosing a row runs the usual address check and sign-in. Other ports and older servers still work by typing the address.

In the bundled client and in a signed-in server workspace, **Connect with OpenRouter** opens the normal browser through the native `connectOpenRouter`. OpenRouter can't return to either WebKit view from there, so the app listens on a free port of 127.0.0.1 until the browser comes back. That port accepts a code only at `/openrouter` with the right state, and sends the browser on to `or3-mac://openrouter`. The code is worth nothing without the PKCE secret, which the browser never sees.

Who holds that secret depends on the mode:

- **Bundled (no account):** the local page keeps the secret, exchanges the code and saves the key in the app's local store.
- **Signed-in workspace:** the server's account-bound OAuth transaction is unchanged. The app routes the returned code and state back to the workspace that started the connection, and the server exchanges the code and stores the key as it does for that account on the web. The browser needs no OR3 sign-in.

A web browser goes to OpenRouter and returns to the OR3 site itself. For a remote workspace, the address where you started sign-in handles the callback. The browser validates its tab and account after unlock and the verified workspace channel carries the one-time code and verifier to the Mac for exchange and storage.

## Run a server on this Mac

Choose **Use your own server** on the login screen or **Settings → Switch server** from a saved workspace. **View → Switch Server** (⌘3) opens the same picker directly, even on a server’s sign-in page. Both paths offer discovery and **Create local server**. The previous workspace stays selected until the new server is ready and any linked-device prompt is accepted.

The shell checks the installation state without opening Keychain or starting a process until you choose it. It launches the included Node runtime on a private HTTPS address on `127.0.0.1`. It creates one Basic Auth owner and opens the workspace using a single-use desktop sign-in grant. Users need no Docker, separate Node installation or vault service.

**Remote access** is opt-in. For a staging build set `OR3_MAC_REMOTE_ORIGIN` to the Cloud directory (`https://staging.or3.chat` or `https://or3.chat`) at build time. The build uses `OR3_REMOTE_ACCESS_ORIGIN` as a fallback. An empty value hides the feature. A working hosted directory, wildcard DNS, TLS and relay are required. Shared also requires the hosted gateway to be enabled.

The remote client uses named workspace operations for the Shop, plugin settings, isolated packages and workspace models. The Mac checks the active identity, permissions and grants. On verified or3.net workspaces, **Admin → Plugins → Whole site → Remote access** controls trusted V2 browser packages. Owner only is the default. The Mac checks policy on each package request and activation, and the browser checks the client entry digest before import. Installation and grant review stay on the Mac. Rebuild the Mac server and web client together to use these operations.

The bridge requires the original personal workspace to be active and have exactly one member. It excludes settings and plugin grants from sync. Remote downloads support resuming with a fresh one-use handle and a matching filesystem ETag. When a sleeping Mac appears private to a signed-out member, **Check for member access** refreshes sharing availability without opening the owner session. After a backup restore, each returning member needs a new invitation and must change their restored password before resuming access. If the Mac finished enrollment but the reply was lost, choose **Sign in instead** on the invitation form and enter the current password. If the Mac saved the account or password change before enrollment was interrupted, ask the host for a new invitation and use the current password.

On a running managed server choose **Settings → Remote access**. Authorize the Mac with a paid account, then scan the QR code on another device. Sign in with the same account, compare the numbers, approve on the Mac and set up a passkey or PIN. During setup, supported devices can switch back to **Create passkey** before saving the PIN. The Mac starts in Private. Shared adds separate sign-ins and starts with invitations only. Choosing Private disconnects members. Removing the server or restoring a backup requires a fresh authorization. Switching servers, quitting OR3 or letting the Mac sleep interrupts access. Optional stay-awake applies to idle sleep on external power only.

Settings groups the remote link, paired devices, sharing and power controls on the Remote access page. Copy actions confirm success only after the native clipboard write. Allow shows pairing progress while the host registers the device. A temporary missing renewal route retries without erasing device approvals. An expired lease still stops traffic. Wait for Private or Shared in the Mac app after browser approval. If turning off access fails, free disk space and choose Retry.

**Custom address** opens the hosted account settings. One paid account can reserve one name, including before connecting a Mac. The next renewal updates the QR code, clipboard link and new invitations, including while sharing is active. A named link opens the workspace directly. All workspace links use or3.net. Reconnect the Mac and pair devices again when switching from an earlier preview. Pairings are specific to each address. Settings shows the hostname under duplicate device names. Devices paired on the generated address keep working there even when a custom address is active.

The native shell asks for Mac owner authentication before enrollment and sends management commands over its child process pipes. The hosted account credential, workspace identity and device approvals stay encrypted with a Keychain-derived key beside the local server and outside its backups. The local HTTPS listener remains loopback only. A remote link never grants access to the Mac admin window, local agents or the desktop bridge.

The server uses `~/Library/Application Support/OR3/Server` for its manifest, Basic Auth, SQLite sync, encrypted credential database, files and settings. With `OR3_AGENT_DATA_DIR` set it uses that path with `.local-server` appended. The shell keeps the installation key in Keychain and passes it through the child’s input pipe. It verifies the supervisor’s ephemeral TLS certificate for the exact origin. No system trust settings change.

**Quit OR3** stops the child. On relaunch the shell resumes a selected local server and respects a previous sign-out. **Remove** clears the WebKit session and keeps the server files and key. Choose **Start local server** to return. Missing keys, incomplete files and a busy saved port can prevent startup. Preserve the original files and key during recovery. The agent connector’s journal snapshots exclude this directory.

The Mac Settings and Agents panels share the dashboard header styles and grouped lists. In **Mac Settings** (⌘,), the selected managed server shows **Copy URL** beside **Switch server**. Expand **Server and backups** in the same list for **Admin dashboard**, **Account credentials**, maintenance actions and **Remove**. Press Escape within the expanded controls to collapse them and return focus to **Server and backups**. The owner and the super admin have separate sign-ins. The native shell authenticates with macOS before showing original credentials or opening the isolated dashboard. The shell never sends the generated passwords to the workspace. If an existing owner changes the password, a rejected automatic sign-in opens the normal Basic Auth form. The new password is not saved by the shell. The credential sheet dismisses after one minute or on leaving the app. Copies expire after one minute if the clipboard is unchanged.

**Server and backups** offers stop, restart, encrypted backup and restore. Stop lasts until you start the server again or relaunch OR3. Back up to a new `.or3backup` file. The server stops for the snapshot and resumes if it was running. The archive covers the server directory, excluding WebKit data and the separate agent connector. It requires the original installation and Keychain key. Restore requires the original authenticated server.json and key, even when current databases are missing. OR3 validates the staged databases and starts the replacement before committing. Once committed, the shell clears that origin’s WebKit data before opening it. Use the password from the backup if prompted. Unsynced changes will be lost. A previous server copy stays beside the directory under `Server.before-restore-*/previous`. At next launch a pending journal rolls back the replacement. A committed replacement with a .reset-workspace marker finishes clearing WebKit before it can sync.

## Build and run

Use a Mac with Xcode 26 or newer, Node 24, npm, Rust stable for aarch64-apple-darwin, and the repository's installed dependencies. Run from the repository root.

```sh
desktop/build.sh
open desktop/dist/OR3.app
```

The script builds the static client and a separate authenticated server with the Node 24 SQLite binding. Tauri CLI 2.13 builds the executable with the locked Rust dependencies. The script packages the connector with its production npm lock, the OpenClaw plugin, npm, and the official arm64 Node 24.24.0 binary checked against the release checksum list and a pinned hash. It verifies the signed app and creates `desktop/dist/OR3.dmg` with an Applications shortcut. The first build needs network access. Set `CARGO_TARGET_DIR` and `OR3_BUILD_TMP` to move build output and temporary files, and `OR3_DEST` to put the app in another folder. Do that while the app in `dist` is open, because the build replaces it.

For Apple silicon Macs running macOS 14 through 26.1, the app includes an OpenClaw dependency lock and signs the two native helpers from those locked packages. Update `openclaw-runtime-lock.json` and the version in `openclaw-runtime.ts` together. The remaining runtime downloads on demand when the user chooses Install. OR3 can start a stopped local gateway for a connected OpenClaw profile on startup or reconnect. It stops only gateways it started when you quit.

The default data folder is `~/.or3/agent-connector`. Set `OR3_AGENT_DATA_DIR` on the executable and any CLI using the same data. Use an absolute path to a private directory owned by the current user. The app asks before taking over a terminal connector. Only that directory's live, same-user `open.sock` peer, matching the foreground owner's PID, can receive the stop signal. A sibling `.before-upgrade-*` snapshot precedes the first desktop open of an existing journal and subsequent schema changes. It includes local keys, so protect it as carefully as the original. OR3 removes its own generated snapshots after a week, or as soon as a chat is deleted. Keep personal copies under a different name, such as `my-or3-rollback`. OR3 treats folders that match its generated names as its own, even a folder named `agent-connector.copying-backup`. Personal copies still contain deleted chats and local keys, and are yours to protect and remove.

## Verify without an account

Use a separate test build. The test harness creates its own home, uses a minimal PATH and sends only practice messages. It refuses to register a login item, open the browser or deliver a system notification. The normal app has no test script or test controls. Leave the Mac awake for the long check.

```sh
work=$(mktemp -d /private/tmp/or3-check.XXXXXXXX)
HOME="$work" OR3_AGENT_DATA_DIR="$work/data" node --test desktop/test/control.test.mjs
OR3_CHECK_DEST="$work/OR3.app" desktop/build.sh check
node desktop/test/run.mjs "$work/OR3.app"
node desktop/test/run.mjs "$work/OR3.app" --terminal
node desktop/test/run.mjs "$work/OR3.app" --crashes
node desktop/test/run.mjs "$work/OR3.app" --soak
node desktop/test/workspace.mjs "$work/OR3.app"
```

`workspace.mjs` runs the app against pretend OR3 servers on this Mac. They cover every wrong address, signing in, connecting OpenRouter through a local port, a page that tries to reach the app, links and trips to other sites, a server that stops, switching and removing. `e2e/agents-link/server.mjs` does the same with a real OR3 site, relay and browser. See [its guide](../e2e/agents-link/README.md). Check builds give WebKit a fixed key for what pages save, because a pretend home has no keychain. The normal app uses the Mac's.

For terminal-only checks, use the resources from a local build. The disposable server test verifies the owner and admin accounts, Agents policy, synthetic credential storage and session recovery.

```sh
OR3_MAC_SERVER_RESOURCES="$work/OR3.app/Contents/Resources" node --test desktop/test/local-server.test.mjs desktop/test/local-server-backup.test.mjs
```

`panel.test.mjs` exercises native switching, cancellation and local server recovery. It launches WebKit and can interrupt work on the Mac. Run it separately when appropriate. The default fixtures need only `bun install` and Xcode's command line tools. Set the same `OR3_MAC_SERVER_RESOURCES` variable to include the real server. The test shell uses an isolated test key under `/private/tmp` and leaves your login Keychain alone.

```sh
node --test desktop/test/panel.test.mjs
```

For the local link check, use a Mac with an Apple Development identity and a local `iroh-relay` executable. Build a fresh check bundle so macOS can validate Node and iroh together.

```sh
OR3_SIGN_IDENTITY='Apple Development' OR3_CHECK_DEST="$work/Link.app" desktop/build.sh check
node desktop/test/run.mjs "$work/Link.app" --link /path/to/iroh-relay
```

The harness runs the relay on 127.0.0.1 port 26471. It checks the notification target with a practice chat, opens **Link your device** from the menu and presses the button. It checks the waiting screen, the offer and its local relay, then quits with the offer open. The connector must exit normally and remove its socket. Relaunch must find the saved chat and no open offer. The test accepts the local browser handoff without opening a browser or posting the offer.

The terminal check uses port 26371, declines once, then authorizes only its own terminal PID. The crash check verifies restart delays, the three-crash warning and cleanup after abrupt parent loss. The soak runs for at least 30 minutes. It closes and reopens the window, simulates sleep signals, kills four child connectors and rechecks completed transcripts before continuing. The practice agent keeps its own session in memory, so a crash needs a fresh practice chat. The harness never resends a message. Set `OR3_CHECK_SCREEN` to keep a snapshot of the first test window. See [the shell check](SHELL-CHECK.md) for results and manual checks.

## What has access

The app boots an empty local document. It removes generic WebKit and Tauri IPC scripts and handlers, installs a main-frame-only script, and loads the bundled client. Native code checks the WebKit view, frame and security origin on every message. The bridge covers connector requests, events, HTTPS links, notification refresh, settings, server access, connecting OpenRouter, the server page's appearance and Finder actions. The web view cannot submit prompt answers or supply paths for the shell to open. Downloads require a native save dialog.

## Menu bar and notifications

Open the menu bar item to see chats that need an answer first, then active chats with elapsed time. Pick a row to open it. The Dock badge counts outstanding approvals and questions. Turn on **Agent notifications** in Settings to receive alerts. They open the same chat, continuing after a reading unlock if needed. Muted chats stay quiet. OR3 skips alerts when that chat is already visible in the active window.

**New agent chat** opens the Mac's agent picker with a fresh chat action. **Settings** (⌘,) can register ⌥ Space, ⌃⇧ Space or ⌘⌥⇧A while OR3 runs, including when the main window is closed. The shortcut is off by default. New setups default to ⌥ Space. Existing shortcuts stay unchanged until you choose another. You can also start OR3 at login and choose which completed replies should notify you. The default is replies taking two minutes or longer. Stopped, failed, archived and muted chats do not send completion alerts. Notifications hide names unless you opt in to including the agent and chat title. They never include the reply text.

**Link your device** opens the existing offer or starts one. Manage existing devices under **Agents on this Mac → Your devices**. **Lock after** sets a separate idle period per device, including the local Mac.

## Files on the Mac

Drag files from Finder into a supported agent composer. The existing attachment checks apply before sending. In the bundled app you can reveal a confirmed project folder in Finder and open supported chat attachments with Quick Look. The native app resolves IDs using the connector and gives previews a fixed name in a private temporary directory. Closing a preview removes its temporary copy. A crash can leave a copy in the Mac's temporary folder.

**Recent Downloads** in the menu bar remembers up to ten successful Save panel destinations for this session. Choose **Show in Finder** or **Quick Look**. **Clear Menu** forgets these entries and keeps the files. Signed-in server pages have no Finder bridge.

The connector runs without its development HTTP server. It listens on `desktop.sock` in the private data folder. A private, temporary directory alias keeps long paths within macOS's socket limit. The shell checks file type, owner, permissions, peer UID and child PID before authenticating with the one-time key supplied over stdin. Losing the parent pipe or socket stops the helper. No requests are replayed after a crash.

The window and shell have separate owner clients. Only the shell sees prompts and menu controls. Installation plans and device confirmation text come from the connector. The initial button cancels. The optional second argument to `runDesktop` accepts the remote host's link, start, power and stop hooks. The CLI passes it, and it stays closed until a device is being linked or is linked. The menu opens the devices on the bundled agents page.

The relay comes from the server in use. The app asks `/api/server-info` at start, on wake and every 30 minutes, and keeps the last answer. Without a relay, **Link your device** is hidden. `OR3_AGENT_RELAY_URL` in the app's own environment wins over it, for tests.

## The window and icon

The title bar takes the page's own colour, and its text turns light or dark to match. Pages still follow macOS's setting, not the window's. The app's screens over a server's page take that page's mode and theme instead, so the panel is never light over a dark workspace. The page reports two names, such as `dark` and `blank`. `workspace.m` refuses anything else, and the bundled client uses its own copy of that theme or keeps its own. No colours, styles or scripts cross over. The names are kept for the server in use and forgotten with it. The app's own saved theme isn't changed, and applies in chats opened without an account. The window restores its size and position within the available screen, even after a display is unplugged. Started by macOS at login, OR3 shows only its menu bar item.

`icons.mjs` cuts `icons-src/app-icon.svg` into layers, and Xcode's `actool` turns them into `Assets.car` for macOS 26 and later and `OR3.icns` for older ones. Don't replace the second with a hand-made one. Newer versions then put a grey plate behind the small sizes.

## The server's window

`workspace.m` shows the server's pages in a second web view with its own data store for each server, in the same window. It never gets the bridge above. `workspace.js` puts one small object on the top frame at exactly that address. Through it the page can show the app's agent screens, start signing in, and collect the sign-in code once. The script also reports the page's mode and theme, as described above. Nothing else is open to it.

- **Connect with OpenRouter** uses the browser and the local port described above, not a window inside the app.
- Links to other sites open in the browser. A payment or sign-in page that has to come back opens in a small window without that object, and only if it has something to show. Google refuses embedded sign-in, so it goes through the browser.
- Signing in opens the browser with `ASWebAuthenticationSession`. A server without app sign-in shows its own sign-in page in the window instead.
- WebKit seals keys that pages save with one of its own in the login keychain, named after the bundle ID. An ad hoc build changes its signature every time, so macOS may ask about that item again.
- `defaults write net.or3.mac workspaceAgents -bool YES` lets the server's pages use the agents, after macOS asks. This development switch is off by default for external servers. The server started by this app enables workspace Agents by default. If a previous build saved Agents as off, opening a chat offers to turn them on and continue. Cancel leaves the preference unchanged. A server-wide opt-out still applies. [The security design](../packages/agent-link/SECURITY-DESIGN.md) describes it.

With `workspaceAgents` on, as in the test launcher:

- **Agents** first opens the app's private chooser of detected agents, before anything is linked. A server with hosted agents still lets the person choose the Mac's.
- **Change bird** in signed-in chat settings opens the Mac picker for that agent. Only the binding ID crosses the workspace bridge. The bundled app handles previews and saves. The same picker is available from the connected agent’s **…** menu.
- **Rename agent** in chat settings works the same way: the page sends the binding ID and the app opens the name for editing. The page can't suggest a name. Saving or cancelling returns to the workspace.
- Select a connected agent’s row to open its chat. The first time, OR3 asks to link this workspace. The chat then opens in that workspace. With workspace tabs, the open document stays in its tab and the same chat reuses its agent tab.
- **Connect your local agents?** appears only for the active server started by OR3. Other servers keep the address and trust warning. The workspace grant covers all connected agents. Pages and their plugins can read agent chats and send while unlocked. Approvals stay in native dialogs.
- Denial or an error never sends a signed-in person to the bundled client. With the setting off, the panel explains why and offers **Open chat without an account** only after a chat is selected.

HTTP works only for localhost or 127.0.0.1. Only `/agents/link` on that exact HTTP host and port can open through the bridge. Notification clicks send `#or3-mac=thread&threadId=<encoded ID>` to the bundled page. The shell gets the ID from the connector and keeps message text out of the notification.

## Signing, release and recovery

Local builds use Apple Development when available. Set `OR3_SIGN_IDENTITY=-` for ad hoc or set it to the full identity name to select one. Test builds use ad hoc signing unless explicitly given `OR3_SIGN_IDENTITY='Apple Development'`. The script checks iroh, SQLite and OpenClaw under both signatures. The app uses hardened runtime. For ad hoc tests only, the Node helper omits hardened runtime so it can load native modules without a shared Team ID. Only Node has the JIT entitlement, and only the app has the microphone one. Neither local signature is suitable for distribution.

Before a release, follow the workspace release operations and [release guide](../docs/releasing.md), including explicit release approval, a clean qualification, unused version and matching tag. The app gets its version from `Cargo.toml`. Release credentials must stay outside this checkout.

1. Supply `OR3_SIGN_IDENTITY` with the full Developer ID Application identity and `OR3_NOTARY_PROFILE` with the name of a configured notarytool Keychain profile. The script submits the signed app and disk image to Apple and staples and validates both tickets. Leave the profile unset for local work.
2. Updates are compiled out unless **both** `OR3_UPDATE_URL` and `OR3_UPDATE_PUBLIC_KEY` are set. Use an independent HTTPS release origin and a dedicated Tauri updater key. The manifest must name the signed archive on that same origin for darwin-aarch64. Supply the external private key file through `TAURI_SIGNING_PRIVATE_KEY_PATH` and its passphrase through the release secret store as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. The build emits a version-bound signed `OR3.app.tar.gz`. Never commit a private key or reuse an OR3 server key.
3. On a clean Mac verify Gatekeeper, the stapled image, fresh installation, an existing journal, first sign-in and reply, signing in to a server with a password, a passkey and Google, staying signed in after an update, Touch ID, network loss and an actual lid sleep. Test a valid update, invalid signature, wrong version, insufficient disk space and recovery before publishing any artifacts. Verify artifact hashes against the build and retain the last known good signed download.
4. With automatic updates enabled the app checks on launch and then once a day. A verified download waits in memory. On an ordinary quit, after the connector exits, the updater saves the current app in its Application Support directory in place of the copy from the last update, then installs for the next launch. Logging out or shutting down doesn't wait for that, so the update installs on a later quit. A failed swap uses Tauri's rollback. A new version that fails after launch still needs manual recovery. Quit both processes, keep a separate copy of the current data under a clearly different name (such as `my-or3-rollback`, not one containing `.before-upgrade-` or `.copying-`), restore the previous signed app, and check journal compatibility before opening it. If necessary, select a separate copy of the matching pre-upgrade snapshot with `OR3_AGENT_DATA_DIR`. Keep newer data for reconciliation. Never overwrite the only copy.

Apple notarization, update delivery and recovery on a clean Mac require release qualification. Building this app does not publish anything.
