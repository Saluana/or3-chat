# Plugin Access Gating

Plugin gating controls which plugins, dashboard items, and sidebar surfaces a user can see and interact with. It has two distinct jobs that must both work correctly:

- **Client-side gating** hides UI surfaces the user can’t access. This is a UX concern — it keeps the interface clean and avoids confusion.
- **Server-side enforcement** blocks unauthorized requests at the API level. This is the actual security layer. Client gating can be bypassed; server enforcement cannot be.

If you only gate on the client, a motivated user can hit the server routes directly. If you only gate on the server, authenticated users see a full UI that errors when they interact with it. You need both.

---

## Trusted plugins on remote Macs

On the Mac, open **Admin → Plugins → Whole site → Remote access**. Trusted plugins run inside the app and can read chats and act as the signed-in person. Everyone requires closed or invite-only registration. Members see a notice before sign-in when trusted plugins may run. Review the package before allowing other users to run it.

| Setting | Who can use trusted plugins remotely |
| --- | --- |
| Disabled | Nobody |
| Owner only (default) | The Mac owner on approved devices |
| Selected users | The Mac owner and the accounts you choose |
| Everyone | All authenticated users with access to the server |

Select **Save changes** and reload any open remote tabs. The Mac checks new requests immediately. Reloading removes previously loaded plugin code from the page. Workspace permissions, package approval and grant checks still apply. Isolated plugins keep their existing permissions.

Both isolated and trusted remote plugins run on **or3.net** workspace addresses. Trusted V2 browser plugins should bundle their client entry and use the host’s Vue and OR3 SDK imports. Direct Mac services, arbitrary server routes and raw secret access are unavailable remotely. Members and owners can use permitted plugin interfaces remotely. Model calls to plugin tools require opening the chat on the Mac.

## The policy model

Every plugin or page surface can declare an access policy:

```ts
access: {
    authRequired?: boolean          // must be authenticated
    requiredWorkspaceRoles?: ('owner' | 'editor' | 'viewer')[]
    requiredEntitlements?: string[] // e.g. ['paid', 'enterprise']
    mode?: 'all' | 'any'           // default: 'all'
}
```

Policies come from two sources and are merged together:
1. **Plugin defaults** — set in the extension's `or3.manifest.json` or passed to `registerDashboardPlugin(...)` at runtime.
2. **Workspace admin overrides** — stored in `plugins.settings.<pluginId>.access`, allowing admins to tighten or loosen defaults per workspace.

`mergePluginGatePolicy(...)` handles the merge so you never need to manage this manually.

### Where enforcement state is stored

Access policy, enablement, and consent are security-authoritative. They are
stored in provider-private, workspace-scoped settings with atomic
compare-and-set — SQLite `admin_workspace_settings` and Convex
`host_settings` — never in the client-syncable `kv` table. Convex writes go
through the host server with the deployment admin key; ordinary workspace
owners and editors do not need deployment-admin membership, and a client token
cannot mutate this state directly. Convex sync additionally rejects reserved
`kv` writes (`plugins.*`, `admin.guest_access.enabled`, and
`plugin:<id>:setup-values*`) so migration can never copy a client-seeded setup
document.

When upgrading a host that previously stored these keys in Convex `kv`, the
old values are not trusted: enablement, consent reviews, `plugins.settings.*`
documents (which carry the access override), migration state, and guest access
must be re-established through trusted host paths (fresh approval where
required). Saved setup values and the AI spend ledger migrate explicitly, with
the ledger copied byte-for-byte so an active budget window cannot reset.
Unknown keys are never copied.

---

## What the gate actually evaluates

`evaluatePluginGate(...)` takes four inputs and returns an `allowed` boolean plus a `reason` string:

- **`session.authenticated`** and **`session.role`** — from the resolved `SessionContext`
- **`entitlements`** — resolved separately per request (can be empty if no resolver is registered)
- **`pluginEnabled`** — whether this plugin is enabled in the workspace's `plugins.enabled` list

The `pluginEnabled` check only applies to **installed extension plugins** (those with a manifest). Built-in IDs like `core:*` bypass this check intentionally — otherwise a misconfigured `plugins.enabled` list could accidentally lock admins out of core functionality.

---

## How client-side gating works

The client uses `getPluginGateDecision(pluginId, policy)` from `app/utils/plugins/access-gate.ts`. The logic is optimistic-first, then authoritative:

1. **Immediate local decision** — computed from the cached session context, including its host-resolved entitlement IDs. This renders instantly without a network round-trip, so the UI doesn't flicker on load.
2. **Server decision fetch** (when `SSR_AUTH_ENABLED=true`) — `GET /api/plugins/access?pluginId=...` is called asynchronously and reconciled with the local decision.
3. **Conservative merge** — `allowed` only if *both* the local and server decisions allow it. If the server says no, the local yes is overridden.

Decisions are cached per plugin and scoped by
`authenticated|userId|workspaceId|role|entitlements`. When any of those change
(for example, workspace switch, sign-in, or an entitlement refresh), the
decision cache is invalidated automatically.

This gating runs for dashboard plugins/pages, sidebar surfaces, pane apps,
document/thread history actions, project-tree actions, editor toolbar buttons,
and editor node/mark/extension descriptors. Standalone registries require the
contribution to provide its owning `pluginId` when workspace enablement or
server policy lookup should apply.

---

## How server-side enforcement works

Call `checkPluginAccess(event, { pluginId })` or `requirePluginAccess(event, { pluginId })` from `server/utils/plugins/access/require-plugin-access.ts` at the top of any protected server route.

Internally it does:

1. Resolve the session (cached within the request, so this is cheap if already called).
2. Look up the plugin's manifest defaults if it's an installed extension.
3. Load workspace plugin settings and merge any admin access override.
4. Resolve entitlements for this request.
5. Call `evaluatePluginGate(...)` with all of the above.
6. On deny: throw `401` for unauthenticated requests, `403` for everything else.

`requirePluginAccess` throws on deny. `checkPluginAccess` returns the result and lets you handle it yourself.

---

## Avoiding auth flicker in the dashboard

If you render the dashboard plugin grid before the session is resolved, plugins that require auth will briefly appear then disappear as the access check resolves. To avoid this:

- Give all dashboard items (including built-in/core ones) an explicit `access` policy so the gate has something to evaluate immediately.
- When `SSR_AUTH_ENABLED=true` and the session is still loading, defer rendering the plugin grid rather than showing a partially gated view.
- The server decision from `/api/plugins/access` is the ground truth — the local decision is just a fast first render.

---

## Example

```ts
registerDashboardPlugin({
    id: 'workspaces',
    icon: 'pixelarticons:users',
    label: 'Workspaces',
    access: {
        authRequired: true,
        requiredWorkspaceRoles: ['owner', 'editor'],
    },
});
```

A `viewer` will not see this item in the dashboard, and even if they navigate directly to the plugin's route, the server gate will return 403.

---

## Troubleshooting

**Plugin visible when it shouldn't be, or missing when it should be visible:**
- Check `/api/plugins/access?pluginId=<id>` — the response includes `allowed`, `reasons`, and `effectivePolicy` so you can see exactly what the server evaluated.
- Check `/api/auth/session` to confirm you have the expected `role` and workspace in scope.

**Plugin always denied with `plugin-disabled`:**
- This only applies to installed extensions. Check that `plugins.enabled` for this workspace contains the plugin ID.
- Built-in (`core:*`) plugins should never hit this — if they do, the ID is being misidentified as an extension.

**Admin override not taking effect:**
- Verify the shape of `plugins.settings.<id>.access` in workspace settings. A malformed override silently falls back to plugin defaults.

**Plugin ID instability (works once, breaks on reload):**
- An installable workspace plugin's manifest ID and exported workspace-plugin
  ID must match.
- Contribution IDs may be separately namespaced. The workspace runtime injects
  the owning manifest ID into its dashboard, sidebar-page, pane-app, and
  message-action registrations. Plugins that call standalone registries
  directly should set the optional `pluginId` field themselves.

## Related

- [Identity, Workspaces, Roles, and Entitlements](/documentation/cloud/auth-system)
- [Authentication System](/documentation/cloud/auth-system)
- [Cloud Providers](/documentation/cloud/providers)
- [Troubleshooting OR3 Cloud](/documentation/cloud/troubleshooting)
- [Source UI registries](/documentation/start/source-map#extend-source-ui-through-its-registry)

## Shop access

When a plugin has a Shop offer, its terms add a personal access check to the existing site and workspace gates. For Included in plan, the viewer needs a current personal plan or a retained grant. Closing the Shop and unlisting an offer leave these gates in place. An unreadable offer denies access to its own plugin. See [OR3 Shop](/documentation/plugins/shop).
