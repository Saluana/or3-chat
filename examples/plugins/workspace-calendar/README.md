# Workspace Calendar

This portable sample contributes a calendar, an Open calendar shortcut, and a full pane. The recurring demo meetings on the 8th and 18th of each month are shared. The calendar also shows the signed-in member’s saved meeting recordings on their capture dates. It requests recording metadata only. The host scopes the query to the current workspace and member.

## Run the example

From the OR3 repository root, build the SDK and link the sample to this checkout’s SDK before bundling it.

```sh
(cd packages/plugin-sdk && bun run build)
(cd examples/plugins/workspace-calendar && mkdir -p node_modules/@or3 && ln -sfn ../../../../../packages/plugin-sdk node_modules/@or3/plugin-sdk)
bun packages/plugin-sdk/bin/or3-plugin.mjs build examples/plugins/workspace-calendar
bun packages/plugin-sdk/bin/or3-plugin.mjs validate examples/plugins/workspace-calendar/dist
```

Install the built package in a disposable workspace and approve its declared grants. Open **Customize start screen**, select an empty cell, and add **Calendar**. Set Display to **Agenda** for a compact event list. Add another Calendar placement to compare months independently. Choose a date, then **Open calendar** to carry that selection to the registered pane.

The manifest provides the static preview used in the picker and editor. The worker handles mount, update, and unmount requests using the host-issued view ID. Rendering with that ID updates one placement. Rendering without it updates the pane. Each activation reads only its member’s authorized data.
