# Install and manage plugins

Open **Plugins → Shop**, select a plugin and review what it can do. Choose **Get** or **Add to My plugins**. Use **My plugins** to check its status or finish setup. Choose **Open** when the plugin has a workspace pane. For chat tools, go to **Chat settings → Plugins & Connectors**. Your Chat account is enough. Refresh the list to see versions installed by your site administrator.

## Site administrators

Open **Admin → Shop → Plugins → Check for updates**. Review the installed version, proposed version and permissions, then choose **Update to …**. Keep the page open while Chat tests the update and refreshes the Shop listing. The current release stays available during testing. Chat reuses an active workspace or the previous installation workspace when available. If there’s no suitable record, choose a workspace once. Testing leaves disabled plugins off.

After the update, users can open **My plugins** and choose **Enable** for a disabled plugin. **Show hidden** only restores a row to the list. New users get the installed version from **Shop**.

Sign in to Admin in the same browser to see **Dashboard → Marketplace (admin)** and manage site releases. Workspace admin access alone does not grant installation rights.

| Section | What you can do |
| --- | --- |
| Discover | Find a plugin and review its permissions before installing it. |
| Installed | Choose **Open** for plugins with an available workspace pane. The **⋯** menu holds settings and other actions. |
| Updates | Check for a newer version and review changes before installing. |
| Library | [Connect your account](/documentation/plugins/library) and find purchases. |

If Discover says the store isn’t connected, try **Installed**. Plugins already on the site can still work. Ask a site administrator to connect the store for new downloads.

For private site releases, follow [OR3 Pro and Writing desk](/documentation/plugins/pro). Review each version separately, including eligible first installs after coverage ends. Back up the site and test compatibility before changing Chat versions. Publishing requires no Pro purchase and follows the same review and signing checks.

**Configuration ready** means the required settings and connections are complete.
Trusted workspace apps can open their interface directly from Configure; they do
not require an unrelated document selection. Plugins that operate on a document
or message keep their selection requirement and explain how to supply it.

## Administrator scope

**Admin → Plugins → Whole site** loads without selecting a workspace. It contains the allowed plugins, shared package inventory, rollouts/defaults, source installation, rollback, and uninstall. Shared rollback checks every enabled workspace; uninstall disables the package across all workspaces and retains saved data. Both keep their existing exact-package and lifecycle protections.

**Workspace** contains enablement, configuration, permission grants, development admission, and canary/promotion checks for the explicitly selected workspace. Workspace details link directly here. The URL preserves the target and plugin/rollout links; changing the Chat workspace does not change an admin target. A restricted workspace administrator remains limited to their authorized workspace.

For a V2 ZIP or URL upload, a system administrator first opens **One workspace** and chooses the target workspace. Expand **For developers: install from source**, then use **Add from .zip** or **Add from URL**. The upload prepares an inactive candidate for that explicit workspace; review permissions, run its canary, and promote it before activation. The source-install setting and V2 package loader must both be enabled. If the upload reports that package loading is disabled, the site administrator must enable `OR3_PLUGIN_MODULE_LOADER_V2_ENABLED` and include the target workspace in any configured module-loader allowlist before retrying. Whole-site uploads remain available for legacy source plugins, and restricted workspace administrators cannot upload site code.

New ZIP installs require an ID starting with a letter or digit. Older
punctuation-prefixed installations can still be listed and removed. The host
checks ZIP paths, headers, sizes and checksums before writing V1 or V2 packages.
Symbolic links are refused. URL installs honor the same configured archive
limit as uploads and refuse reserved network addresses.

## Before installing

You need an authenticated OR3 Cloud workspace and a site configured for
marketplace installation. Static builds cannot install or run these packages.
Portable plugins work in Safari (including the iPhone Home Screen app), Chrome and Edge. If installation is
unavailable, the page explains the missing configuration or permission;
[Runtime and security](/documentation/plugins/runtime-and-security#operator-configuration) covers
administrator setup.

Installing requires an owner or administrator with the required authority.
Browsing a workspace catalog does not grant installation authority. The global
system-admin login is separate from a regular Chat session.

## Find and install a plugin

1. Open **Discover**, search or filter by category, and view a plugin's details.
   Listings can include screenshots, an embedded YouTube demo, and a source repository.
   A listing can inherit the plugin's manifest icon.
   **Works offline** means the publisher says the core features keep working
   if your connection drops after OR3 and the plugin have loaded.
2. Review the exact version, its release notes when provided, requested permissions,
   external costs, and compatibility. If it is a paid release, connect the account that owns it in
   [Your Library](/documentation/plugins/library).
3. Choose the installation action and approve the requested access.
4. Complete **Configure** if settings or a connection are required. Continue
   the same installation when setup is ready.
5. Let the browser finish the package check. Once installed, try the plugin in its workspace pane or wherever it adds a feature.

The server downloads and verifies the signed package; a plugin cannot choose
an arbitrary download URL. The installation records its progress, so refreshing
or closing the page does not erase completed work.

An empty Discover list can mean the administrator has not approved any releases
for the site. In **Admin → Plugins → Whole site → Allowed plugins**, a system administrator
reviews a signed exact release and chooses **Approve for this site**. Hiding a
listing blocks new acquisition and enablement; it does not stop workspaces
already running it. A purchase in Library does not bypass site approval.

## Installed, enabled, and running

| State | Meaning | What to do |
| --- | --- | --- |
| Installed | A verified package version is selected on the instance | Enable it in the workspace where you want to use it |
| Enabled | The workspace allows that package | Finish its permission review and setup if needed |
| Running | This browser observed the exact selected package activate | Open it and check the feature you intend to use |
| Needs setup | Required settings or connections are incomplete | Open Configure, finish setup, and Continue |
| Browser check pending | Installation exists but activation was not observed here | Open the plugin or use Run check; do not reinstall just to repeat the check |

**Installed → ⋯ → Troubleshooting → Run check** refreshes the server state and observes activation in
the selected workspace for up to 30 seconds. It does not run a paid model call
or a workflow. A successful activation is not proof that every plugin feature works.
Open enabled portable tools from the plugin library. You can pin a tool to the side rail for quick access. A portable app gets a dashboard entry only when its workspace approves the dashboard registration permission.

## Enable another workspace

Use **Installed** to enable an already installed plugin in another workspace.
Review that workspace's permissions and setup. This does not install a second
copy of the package.

A system administrator can use **Enable workspaces** in Marketplace, or
**Enable or disable workspaces** in Admin, to preview a selected set, all existing
workspaces, or a default for new workspaces. Inspect the exact version and
blocked workspaces before applying. Continue or retry unresolved results in the
saved rollout. Canceling remaining work preserves completed changes. The default
for new workspaces is saved separately from an existing-workspace rollout.

A workspace requiring setup stays disabled. If workspace creation reports a
plugin warning, open its recorded rollout; creating a second workspace is not
a repair step. When a write is still applying, refresh progress before retrying.

## Update a plugin

Use **Check for updates** in the admin console. When a version is already approved but still waiting to install, choose **Finish update** and review the version. Choose **Update to …** once and keep the page open until it confirms the installation. If a license changes, open **Shop settings → Review changes**. If a check fails, check for updates again to see the current step.

In **Dashboard → Marketplace → Updates**, choose **Review update** to install the exact release approved for the site. Disabled workspaces stay disabled. If the release changes, check for updates and review it again.

Review the current and proposed versions, any release notes for the proposed
version, permission changes, and affected workspaces. The update changes the shared code selection for every enabled
workspace. Existing approvals can carry forward when access is unchanged;
expanded access needs administrator approval. A workspace with incomplete setup
or incompatible state blocks promotion and leaves the selected version running.
Switch to the named workspace, resolve the blocker, and Continue the operation.

A failed check before promotion preserves the running selection. If a problem
occurs after promotion, inspect the actual selected and observed versions; do
not assume an automatic rollback happened.

## Restore, disable, and uninstall

| Action | Scope | Saved data |
| --- | --- | --- |
| Restore previous version | Changes the shared selected code after permission, setup, dependency, and state checks | Preserved; code restoration does not undo data migrations |
| Disable | Stops the plugin in a workspace | Preserved for re-enabling |
| Uninstall | Removes the selected package from every workspace | Retained unless explicitly deleted through a separate operation |

**Installed → ⋯ → View details → Manage plugin → Restore previous version** opens an impact review. Every
currently enabled workspace must be compatible with the retained version.
If the selection or workspace set changes, refresh the review. A refused restore
keeps the current version selected. Run a browser check after restoration.

For a workspace-only change, use **Installed → ⋯ → Disable**. Uninstall asks you to confirm the
instance-wide scope and exact package. It first disables the plugin across live
workspaces; a failed workspace write can leave a partial result for you to retry.

## Recover an interrupted installation

After you choose **Cancel**, wait for the operation status to update. **Continue** and **Retry** are unavailable while cancellation is pending.

| Message or problem | Next step |
| --- | --- |
| Continue / interrupted | Resume the same recorded operation |
| Needs setup | Open Configure for the recorded workspace and version, then Continue |
| Unsupported browser | Open the link in Safari, Chrome or Edge |
| Connect Library / coverage required | Link the account that owns the release, then retry |
| Permissions changed or review stale | Refresh and review the exact release again |
| Registry unavailable or download interrupted | Retry when connectivity returns; the operation retains its identity |
| Release quarantined or signature refused | Ask the administrator to select a verified permitted release |
| Installed; activation not confirmed | Open, Run check, or retry plugin startup |

Cancel is available before promotion commits. A cancellation preserves completed
work and the current package. Failed history does not retry itself on refresh.
Operations belong to their recorded workspace; switch there before resuming.
Reopen Configure from Marketplace if an old setup link names a different
workspace, version, or operation.

Use **Technical details → Copy diagnostic report** when asking for help. It
includes package and operation identifiers and structured failure codes, while
excluding credentials, settings values, and document/chat content. Review the
identifiers before sharing.

## If you cannot install

If a plugin is missing from Shop, ask your site administrator to review it.

### Trusted-host browser checks

The browser check imports the reviewed candidate, verifies its declared identity and version, and executes its setup with host services denied. Browser evidence is bound to the current permission-review revision; changing that review requires a new check. Command registrations use the same validation and ownership checks as live activation, without publishing commands or invoking their handlers. The check also validates client tool handlers and dashboard, sidebar and pane components without running them. Setup failures, missing grants, unsupported setup operations, timeouts, and cleanup failures block promotion. A plugin that needs other host services during setup cannot pass this limited check; those contracts require host qualification before promotion. Move secret access and other user operations into command handlers when appropriate.

This check executes trusted code in the host browser; it is not a security sandbox or a substitute for reviewing that code. A pass does not exercise command handlers or prove the whole plugin works. After this validation change, rerun checks for pending candidates: older browser and promotion evidence is no longer accepted.

## Shop and My plugins

On signed-in sites with the storefront enabled, use [OR3 Shop](/documentation/plugins/shop) to get Free and Included in plan plugins. Open **My plugins** from the main **Plugins** area to manage your personal entries even when the Shop is closed. Workspace plugin management continues to control where plugins are turned on.

## Invite email

A site super admin can enable Cloudflare Email Sending for all workspace and signup invitations. Use an authenticated Node deployment with the OR3 secrets service, invite signing, and an HTTPS origin set through `OR3_INVITE_PUBLIC_ORIGIN` or `OR3_PUBLIC_DOMAIN`. Remove any previous standalone sender from the host build before enabling this integration.

1. Open **Admin → Plugins → Whole site → Invite email** and select `or3-cloudflare-invites.admin.zip`. This card accepts only the small settings package. Source archives and workspace plugins belong elsewhere.
2. Enter the Cloudflare account ID, sender on an enabled domain, app name and a dedicated account token with Email Sending Write permission. Save the sender. Keep the token out of tickets and screenshots.
3. Check the package version and digest against your release. Enable email only if you approve sending recipients and private invitation links to Cloudflare.
4. Verify one team and one signup invite using authorized test inboxes. Check Cloudflare activity for queued mail, bounces and suppression. Creation only confirms the saved invite. Share the manual link privately if needed.

Replacing the package or saving the sender disables delivery until you enable it again. To rotate credentials, save the new token, enable and verify, then revoke the old token. Disable stops new sends. Uninstall removes the vault record. Revoke the dedicated token in Cloudflare when retiring the integration.

The sender waits up to five seconds without retrying. Per process, it allows up to three attempts per recipient, thirty per workspace, thirty per inviting user across workspaces and one hundred overall per rolling hour. Safe mode, an unavailable vault or a missing trusted origin prevents sending. The original invitation remains usable.
