# Link your device

From the checkout root on macOS with Node 24, installed project dependencies, Playwright Chromium and WebKit, and the iroh-relay binary used by the desktop link check, run

```sh
PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers node e2e/agents-link/run.mjs /path/to/iroh-relay /tmp/or3-link-results
```

Append `chromium-passkey`, `chromium-pin` or `webkit-pin` to rerun just that case. Leave this checkout's Nuxt dev server stopped. Allow several minutes. The runner starts its own localhost site with open registration for disposable accounts, SQLite, filesystem storage and a loopback relay. It creates a fresh computer for each browser case. Host controls use the authenticated connector API and the real terminal `allow` command. Browser B uses the normal OR3 screens. The practice agent makes no model calls. A test-only Node loader shortens the connector's idle lock to 12 seconds.

The practice agent keeps session IDs in memory. An existing session fails to resume after its process exits. To test actual delivery, the suite holds the first message of a new chat and checks for one completed turn and one reply. It then sends while the site is stopped and after the site restarts. Hot reload is disabled during the test.

The output directory keeps 390 and 1280 px screenshots, millisecond timings in `results.json`, and a search record in `privacy.json`. A synced ordinary chat must be found in both the site's SQLite data and a SQLite backup. Agent markers must be absent from the entire site data directory, including logs and relay output. The runner stops its processes and deletes the temporary homes, credentials and databases on completion or interruption.
