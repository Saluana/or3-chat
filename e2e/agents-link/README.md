# Link your device

From the checkout root on macOS with Node 24, installed project dependencies, Playwright Chromium and WebKit, and the iroh-relay binary used by the desktop link check, run

```sh
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node e2e/agents-link/run.mjs /path/to/iroh-relay /tmp/or3-link-results
```

Append `chromium-passkey`, `chromium-pin` or `webkit-pin` to rerun just that case. Leave this checkout's Nuxt dev server stopped. Allow several minutes. The runner starts its own localhost site with open registration for disposable accounts, SQLite, filesystem storage and a loopback relay. It creates a fresh computer for each browser case. Host controls use the authenticated connector API and the real terminal `allow` command. Browser B uses the normal OR3 screens. The practice agent makes no model calls. A test-only Node loader shortens the connector's idle lock to 12 seconds.

The practice agent keeps session IDs in memory. An existing session fails to resume after its process exits. To test actual delivery, the suite holds the first message of a new chat and checks for one completed turn and one reply. It then sends while the site is stopped and after the site restarts. Hot reload is disabled during the test.

The output directory keeps 390 and 1280 px screenshots, millisecond timings in `results.json`, and a search record in `privacy.json`. A synced ordinary chat must be found in both the site's SQLite data and a SQLite backup. Agent markers must be absent from the entire site data directory, including logs and relay output. The runner stops its processes and deletes the temporary homes, credentials and databases on completion or interruption.

Give `docker` in place of the relay's path to run the same journey through [`deploy/agent-relay`](../../deploy/agent-relay) in Docker. Its gate then asks this site about every device, and the runner first checks that a stranger and a wrong secret are refused. Only the certificate is left out, because everything runs on one computer. The containers are removed at the end.

## Everything that can go wrong in one chat

```sh
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node e2e/agents-link/practice.mjs /private/tmp/or3-practice-results
```

This drives the real screens with the practice agent's scenarios: repeated deliveries, a question, a permission nobody answers, an ignored Stop, a connector that stops halfway through an answer, and a conversation that the agent forgot. It also turns the screen while someone reads an older message. An ordinary chat comes last, against a pretend OpenRouter, and no agent text may reach it. Port 3000 must be free.

## A server of your own, from nothing to two devices

With this checkout's Nuxt dev server stopped, run

```sh
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node e2e/agents-link/server.mjs /path/to/iroh-relay /private/tmp/or3-server-results \
    /path/to/Check.app /path/to/or3-provider-basic-auth/dist/module.mjs
```

An admin sets up a relay in the browser. The check has to name each thing that can go wrong: a name that leads nowhere, no relay, an old secret, and a relay that can't reach OR3. Then the Mac app signs in through that browser and links a second browser without opening one on the Mac. Signing out in the browser must leave the app signed in.

In the server's page, **Agents** must first open the app's private agent list without linking anything. Opening a chat there asks permission once and shows the chat in the same page. Opening it again must not ask, reload the page or lose an unsent message. The list never offers the practice agent, so the check makes its chat and sends the command that **Open chat** sends. It does not press that button. macOS dialogs are answered by the check build.

The check app bundles `desktop/check-link.js` and `desktop/check-workspace.js`, so build it again after either changes.

Leave out the last two arguments to run only the admin's part. The provider is an or3-provider-basic-auth build that has app sign-in. The relay runs from the downloaded folder's secret, but directly and without Docker, so the gate and certificates are not covered here.

## Packaged Mac app with two browsers

On an Apple Silicon Mac, build a signed check app following the [desktop instructions](../../desktop/README.md#verify-without-an-account). With this checkout’s Nuxt dev server stopped, run

```sh
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node e2e/agents-link/mac.mjs /path/to/Check.app /path/to/iroh-relay /private/tmp/or3-mac-link-results
```

This runs the packaged connector, local site and relay. It opens the check app with `open --args -siteOrigin` on both launches and chooses **Use without an account** on the login page the first time, so the offer goes through the browser. Agents, linking and settings open in the dashboard over the chats. The check app passes the local link address to a signed-in Chromium context. A second context on the same account starts with Agents off. The runner compares the codes in both windows before giving the shell the device’s six digits. Only the check build with `OR3_CHECK_ALLOW_DEVICE=1` can accept the matching device prompt this way. It never clicks a real macOS dialog or uses the default browser.

The journey sets a PIN, sends from both windows, quits, holds the first message of a new practice chat, relaunches, unlocks, checks both saved conversations and removes the device in the app. The output directory contains Mac web view snapshots, 1280 px browser screenshots and timings in `mac-results.json`. Keep it private because the screenshots include a short-lived practice code. Temporary homes and account data are removed on exit.

## Several agents from one OpenClaw

```sh
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node e2e/agents-link/several-agents.mjs /path/to/openclaw/openclaw.mjs /private/tmp/or3-several-results
```

This runs a real OpenClaw gateway with its own home, settings and port, and a pretend model on this computer. It adds some of its agents, fails one while OpenClaw is stopped, chats with each, and checks that an agent made later is offered but never added. Port 3000 must be free.
