# Mac shell check

24 December 2026, Apple Silicon, Darwin 27. Keep Tauri. The static OR3 client loaded in Tauri 2 with CLI 2.13.1. The first check used an empty shell with a throwaway WebKit store. Packaged checks used an isolated home, a private data folder and the practice agent. No live provider, real credentials, system clipboard contents or recorded audio were used.

The results below come from builds before the login page, the dashboard's Agents and Mac app pages, and connecting OpenRouter through the browser. The scripts now expect those. Repeat them on a new check build.

| Check | Result |
| --- | --- |
| Long chat | A synthetic 1,000-paragraph transcript laid out at 95,903 px. This checks WebKit layout. A 1,000-turn OR3 virtual list is still untested. |
| Streaming | A File stream delivered all 1,035,890 characters. The packaged app received practice events through the Unix socket and WebKit bridge, including after connector restarts. |
| Editor | Inserting text in OR3's contenteditable succeeded. The draft reappeared on launch two. |
| Attachment | A File passed through DataTransfer and read back with all 1,035,890 characters. Native file selection remains a manual check. |
| Copy and paste | WebKit exposed the clipboard API in a secure context. Interactive copy and paste remain a manual check. |
| Downloads | The bare WebKit download handler saved the 1,035,890-byte blob in temporary storage. The app adds a native save panel. |
| External links | WebKit passed the HTTPS popup to the native handler. The app accepted HTTPS and refused file URLs. Test builds suppress the actual default-browser launch. |
| Microphone | The bare executable lacked getUserMedia. In an app bundle with a microphone usage description it was available. Permission and recording remain untested. |
| Restart | IndexedDB had 0 test messages on launch one and 1,000 on launch two. After Quit the connector socket was gone. Relaunch opened completed practice turns. |
| OpenRouter | The packaged origin is tauri://localhost, and the regular callback requires HTTPS or HTTP localhost. The app now listens on a local port for it, and `workspace.mjs` checks that port with a made-up code. Connecting a real OpenRouter account and paid calls remain manual checks. |

After 13 seconds on the first run, ps reported RSS in KiB of 111,952 for the debug shell, 187,600 for WebContent, 25,024 for GPU and 17,664 for Networking. These figures exclude Node. On the packaged run at about 16 minutes the shell used 62,256 KiB and the bundled Node helper used 68,048 KiB, excluding WebKit subprocesses. RSS includes shared pages.

## Failure and recovery checks

- The first two rapid connector kills produced new peers after 1.32 and 2.44 seconds. The third produced the restart prompt and no further retry after cancellation. Killing the parent in a separate test stopped its helper and removed the socket.
- The terminal takeover test refused once, then accepted the test connector's exact PID. Its owner key survived and a pre-upgrade copy was present. A separate restore test opened a copy and checked the host ID and paused state.
- The shell received a real Codex installation plan and the test dialog declined it. The window could neither see nor answer prompts. The socket test checked the allow path with a fake installer.
- Finder's minimal PATH found a temporary executable in ~/.local/bin. The login-shell check ignored noise and relative paths. A shell sleeping for 60 seconds was cut off in about three seconds.
- A preliminary hard kill showed that the practice agent keeps its own session only in memory. An attempt to continue that session after a crash failed to resume. The endurance test checks saved transcripts and starts a fresh practice chat after each crash. It never resends the interrupted request.

## Local linking

The Apple Development check build completed a practice turn, opened **Link your device** from the menu and clicked the link button. Both the screen and the connector showed a waiting offer with an expiry within two minutes. Its route named the local iroh-relay 1.7.0 instance. The shell accepted the configured local site's linking page with the offer in the fragment. It refused a different host, port and path. The browser handoff was suppressed, so this did not post the offer or link another device.

Quit with the offer open stopped the helper with exit status 0 before the fallback stop signal. The socket was gone. Relaunch with the relay stopped found no offer, read the saved practice turn and completed a second one. The shell also opened the practice thread's notification hash in WebKit. Actual notification delivery and the page opening that chat remain untested.

The commands in [the README](README.md) reproduce the packaged checks. Real sleep, a day on battery, roaming between networks, real agent sign-ins, interactive macOS permissions, login registration, notarization and update delivery still need separate qualification.

## Final bundle

The integrated test build showed **Chat with the AI agents on this Mac**, rows for Hermes, Codex and OpenClaw, and the Settings and Chats buttons. The test checked the menu link, pause, resume, close, reopen, duplicate launch, connector crash, quit and relaunch. The terminal takeover check passed again on these screens.

The Apple Development build passed deep, strict signature verification and disk image verification. The arm64 executable targets macOS 14.0. The app, Node and iroh used hardened runtime and only Node had allow-jit. The packaged Node reported 24.24.0, npm reported 11.21.3 and loading the native iroh library succeeded. With a fresh home, the signed app created a private socket, kept one helper after a duplicate launch and removed both helper and socket on AppKit Quit. At six seconds the signed executable and Node used 98,032 and 66,480 KiB RSS respectively.

Nuxt prerender reported a 404 loading custom icons and missing font and icon warnings. Generation still succeeded and the captured first screen included its icons. Other themes need a visual pass.

## Endurance

A test-only bundle with the earlier static client ran for 1,815 seconds. It exercised 16 close and reopen cycles, 15 pairs of simulated sleep and wake callbacks, a duplicate launch and four forced connector kills. The menu showed Working with the idle-sleep hold active during sampled replies. No Ready sample held it. A history read during the fourth restart failed transiently and the next poll recovered. This test did not deliberately kill an in-flight send.

On quit, SQLite quick_check returned ok. There were 55 completed turns with 55 distinct idempotency keys, 110 messages, five chats and 995 streamed events seen by the test subscriber. The newer integrated Mac screen build reopened the same data, verified the saved turns and finished one new practice turn. SQLite then reported 56 distinct completed turns and 112 messages in six chats. No real sleep or network change was induced.

## Server and workspace window

24 December 2026, the same Mac, Apple Development check build.

| Check | Result |
| --- | --- |
| Pretend servers | `workspace.mjs`, 13 of 13. Wrong addresses, a bad certificate, a redirect, a stolen and a repeated code, a page and frames reaching for the app, trips to other sites, a server that stops, switching, removing, a sign-in that was given up, a second start, dialogs that wait their turn, and logging out. |
| Real OR3 site | `e2e/agents-link/server.mjs`. Signed in through Chromium with a session of its own, allowed the practice agent, unlocked, sent and got an answer in the site's own page, then linked a second browser through a local iroh-relay without opening one on the Mac. |
| Saved keys | WebKit asked for a login keychain to seal the page's keys. The pretend home has none, so macOS showed a dialog and the page waited for it. Check builds now use a fixed key. The normal app uses the Mac's keychain, which is still a manual check. |
| macOS prompts | Answered by the check build. The sign-in window, Touch ID, an Apple Watch, the password and the dialogs themselves remain manual checks. |
| Still manual | Clerk, Google, passkey sign-in, saving a file, the microphone, billing and staying signed in after an update. |
