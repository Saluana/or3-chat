# Running unchanged plugins against the host

From the OR3 Chat root, the normal test project exercises the checked-in Tasks API fixture, the pane hooks and thread history examples, and workspace switching with the bundled build fixture.

```sh
bun run vitest run --maxWorkers=1 tests/unit/plugin-v1-runtime.test.ts app/plugins/__tests__/workspace-plugins.test.ts
```

For real plugin callbacks, point the opt-in project at a directory of **trusted local checkouts**. The tests execute code from these directories in the test process. They read the existing files directly and require no changes to the plugins.

```sh
OR3_TEST_PLUGIN_ROOT=/path/to/checkouts bun run vitest run --config vitest.first-party.config.ts
```

| Checkout | Entry used | Behavior checked before teardown |
| --- | --- | --- |
| `or3-plugin-tasks` | `plugin.client.ts` | Pane, sidebar, sync callback, notification navigation and list search |
| `or3-plugin-tactics` | `plugin.client.ts` | Pane, sidebar and tool availability and response without an attachment |
| `or3-plugin-workflows` | `dist/client.mjs` | Pane, sidebar and message filter |
| `or3-plugin-external-agents` | `dist/client.mjs` | Pane, sidebar and new-tab callback |

The V1 fixtures use the fallback API with V1 hooks and the trusted workspace API with V2 hooks and all surfaces selected. The workspace coordinator suite covers manager cutover and revocation. Both hook engines run the trusted builds using the grants declared in each distribution manifest. Tests use jsdom, fake IndexedDB and stubbed services. They do not install packages, mount the full workspace or test external connections. Worker packages require the isolated browser runtime and must stay out of this host test project.

Set `OR3_TEST_WORKFLOWS_PROJECTS=1` as well to include the separate `or3-plugin-workflows-projects` preview. Version `0.1.1-projects.1` requires the private `ui.workflowHostIntegrations` API, which the base host at `18d7e9df2` lacks. The test reports a setup failure on that host. Do not grant extra capabilities to make this preview load.
