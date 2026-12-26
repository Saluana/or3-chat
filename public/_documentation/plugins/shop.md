# OR3 Shop

Members never need to buy [OR3 Pro](/documentation/plugins/pro). If site coverage ends or the server disconnects from Marketplace, eligible members can still add locally installed listings. Existing workspace choices and data stay in place. The site’s own access rules and separate provider charges still apply.

The Shop is where people find plugins, connectors and prompts for their workspace. On a supported signed-in site, open **Plugins → Shop** in the main sidebar to open the storefront. Use it to browse the shelves your admin set up, search by name, description or tag, or filter by category below the search field. When the Shop has more than one type of item, you can also show only **Plugins**, **Connectors** or **Prompts**. Select a type again to clear it. Changing types resets the category menu to **All categories**. Swipe or scroll across a shelf to browse its cards. Open a listing to see its terms, requested permissions, and any separate costs disclosed by the developer.

Browse cards show the developer’s summary, a one-line price or requirements label, and the workspace status. Open the listing for the developer’s full cost note and Shop terms. For plugins, **Installed** means the plugin is enabled in this workspace, and **Added** means it is in My plugins and can be turned on here. Select anywhere on a card to review the listing. **Owner required** means only a workspace owner can turn it on. For public releases, screenshots and the full description load separately while you review local terms and permissions. For private Pro releases, Shop shows the installed package’s summary. You can add and use these tools without contacting Marketplace, subject to your site’s access and safety rules. A plugin’s detail page includes the version and one of two offers:

- **Free** saves a personal claim when you select **Get**.
- **Included in plan** uses your own current OR3 Cloud plan or trial. Select **Add to My plugins** to save the entry.

Free plugins and plugins you kept can use their declared server actions after your Cloud plan ends. Workspace permissions, required plugins and any separate developer costs still apply.

The Shop confirms the save to **My plugins** first. For workspace owners, setup starts automatically, even if you go back to browsing in the same workspace while the save is in progress. An open **My plugins** tab updates when the save or setup finishes. Other members see the owner requirement before saving and can ask an owner to enable the plugin. If setup needs approval, fails, or requires someone with permission to manage plugins, the entry stays in **My plugins**. Return there to finish setup or turn the plugin on in another workspace where you can manage plugins.

**Open** appears in the Shop and **My plugins** when a plugin has a workspace pane available to you. If the pane does not start, select **Try again** on the listing. Chat tools can work directly in a conversation. For example, to use [a video tool](/documentation/plugins/or-media), go to **Chat settings → Plugins & Connectors → Media** and switch it on for that chat.

Use **Copy link** on a listing to share it. The address uses this site’s domain and the plugin’s ID, for example `/shop/pdf-reader` for a plugin whose ID is `pdf-reader`. Recipients sign in with their own account and see the access and setup options for their workspace.

While browsing the Shop, the featured card and the open listing can share
screenshots and descriptions for the same plugin version and offer revision.
The pane keeps at most 24 entries for up to a minute. Opening a listing still
checks current terms, price and workspace access.

## Prompts and connectors

Prompts and connectors have the same kind of page as plugins and are always free to add. An outside service may still charge for its own account, and the page says so when the site admin noted it.

- **Add prompt** puts an editable copy in **System prompts** in the current workspace. You can read the full prompt first. Later changes to the listing, or its removal, never change your copy. **Open prompt** replaces the button once you have it.
- **Connect** opens the **Connectors** page with the service filled in. Confirm that you trust it to finish. If the service uses sign-in, each person connects their own account. In a shared workspace, someone who manages the workspace adds the connector first. See [Chat connectors](/documentation/plugins/chat-connectors) for what connectors can do and the access they need.

Prompts and connectors do not appear in **My plugins**. Find them under **System prompts** and **Connectors**.

## My plugins

In the **Plugins** sidebar, choose **Shop** to browse or **My plugins** to open something you already have. Both open a separate pane.

If you manage workspace plugins, open the **…** menu beside the plugin and choose **Disable** to stop a plugin for everyone in the current workspace. Your data stays saved. Choose **Enable** to use it again.

**My plugins** stays available when the storefront is closed. Your entries and eligible retained grants follow you across workspaces. **… → Hide from list** removes an entry from view and preserves any rights you hold. To bring it back later, open **My plugins → Show hidden** and select **Restore**. This changes only your list. It never enables or disables a plugin.

When a plan is about to end, an open plugin can show the end date. If your plan expires while connected, the pane pauses, preserves typed text, and allows one last supported export. Renewing can resume the same open pane. If the site cannot verify access when the plan ends, the pane pauses the same way and checks again by itself. You can also use **Try again**. A voice recording in progress is stopped and saved to Files. If you were already using an offline-capable plugin when you disconnected, access is checked again on reconnection.

## Managing the Shop

Enable the storefront under **Admin → Features → Shop**. Site admins prepare and manage it in **Admin → Shop**, whether it is open or closed. **Admin → Plugins** keeps versions, diagnostics and workspace setup.

### Add a plugin

Shop checks the signed release against the running Chat server, required plugin versions and features, available storage and the browser runtime before approval. For a new public installation, Shop can suggest an older compatible release after checking up to three earlier releases. You see the exact version before approving it. Shop keeps your explicit choice, an installed copy or a saved Pro purchase pinned to its release. If a feature is missing, choose another version or update Chat and select **Check again**. A Marketplace release can require features added after your site’s last update.

If installation stops, use **View diagnostics** or **Copy diagnostics** in the same dialog. The report identifies the plugin, release and failed check. After an update, reopen **Finish adding** for an approved plugin. You can keep the original submission.

If the console cannot verify the plugin runtime, check that its own origin serves `/_plugins/host-vue.mjs`, `/_plugins/host-sdk.mjs` and `/_plugins/host-render-proof.mjs` as JavaScript. Reload the console after repairs. **Finish adding** runs a fresh browser check. Installation still requires a pass.

1. In **Admin → Shop → Plugins**, select **Add plugin** and search the marketplace.
2. Choose a plugin and a release. The review shows its requested permissions, any outside costs the developer disclosed, the plugins it needs and its license.
3. Choose **Free** or **In plan**. In plan requires hosted OR3 Cloud billing, an upgrade destination and a license that allows charging. Some licenses also ask you to choose an alternative or confirm that you have read them.
4. If the release is not installed, choose a workspace to check it in. The plugin stays off in that workspace. If asked to choose, you can remember the test workspace on this browser. OR3 checks that it still exists before using it again.
5. Select **Add to Shop**. Follow verification, download, browser startup and listing in the dialog. Keep the tab open until the checks finish.

The plugin appears in the Shop only after every step succeeds for the release you reviewed. If a step fails, the dialog says why, and **Retry installation** resumes the matching Shop installation. Use **Check again** after fixing a prerequisite. If an installation is already in progress elsewhere, finish or cancel it in **Admin → Plugins** first. When a plugin needs settings before it can be checked, use **Open setup**, then return to the dialog. Required plugins must be added first.

Trusted plugins run with site-level access. Review the publisher, permissions and outside costs even when the Shop listing is free. The AI provider permission can expose the configured key in local mode. On Cloud the provider service handles requests on the server.

### Add several plugins

Select up to eight public plugins and choose **Review selected**. Review each release and choose a shared access level. **In plan** is available only when billing and all the licenses allow it without separate decisions. The button counts the plugins ready to add. OR3 checks up to two releases at a time and installs each approved plugin in order. **Retry failed** skips saved listings. Open a plugin separately for setup, a changed release, or a decision about existing members.

### Check the result

**Live** means the open Shop includes the plugin in its catalog. Access rules still apply and each workspace decides whether to enable it. **View in Shop** opens the listing. If the Shop is closed, open it under **Features** when ready.

Filter by **Needs attention** to finish an interrupted installation or resolve a listing problem. **Manage** shows permissions and recent installations, with a diagnostic report for each recorded operation and a link to plugin settings, rollback and removal. Select **Check for updates** to review available releases in the **Updates** view. Use **Hidden** to find listings you have taken off display.

### Add a prompt or connector

You write these listings yourself. They need no marketplace package or license review.

1. Open **Admin → Shop → Prompts** or **Connectors** and select **Add prompt** or **Add connector**.
2. For a connector, paste the service’s MCP address and select **Check**. OR3 reports whether the service answers, whether people need to sign in, and which actions an open service offers. The address must use HTTPS and cannot point at a private network. A service that does not let apps register themselves, or that signs people in through another address, also needs a sign-in client ID.
3. Enter a name and a short description, and for a prompt, the prompt itself. Choose an icon or upload a PNG, JPEG, WebP or SVG logo. The preview shows the card as people will see it.
4. Choose a category, and add tags, a longer description, the maker or a note about outside costs if you need them.
5. Select **Add to Shop**. Turn off **Show in the Shop** first to save it hidden.

Use a connector yourself once before you promote it. The check does not sign in or run any actions.

**Hidden** removes a listing from browsing, shelves and shared links. **Delete** removes the listing for good. People who already added the prompt or connector keep it in both cases.

### Change access and visibility

Use the **Access** and **Visibility** lists beside each plugin. Moving a plugin from Free to In plan shows about how many people keep it before you confirm. Confirmation checks which current users can run the plugin in any workspace, including whether its permissions and required plugins allow it to run, and preserves their qualifying rights.

Open **More actions** for the two larger changes:

- **Unlist** closes new claims and removes the plugin from browsing, the same as setting it to **Hidden**. People who have it keep it.
- **Withdraw approval** also unlists the plugin and pauses new workspace setup until you approve it again.

A change to the reviewed license or requested permissions can pause new claims until you select **Review changes**.

### Arrange the storefront

**Admin → Shop → Storefront** shows a preview beside the controls. Add shelves and banners, drag them into order or choose **Move up** or **Move down** from a section’s **⋯** menu, and select **Save changes** to publish the arrangement. Until the first save, people see the standard Shop.

A shelf has a title and an optional subtitle. Fill it with plugins, connectors and prompts you choose and order yourself, everything of one type, everything in a category, everything with a tag, or the newest items in the Shop. The storefront shows the first four items on each shelf. On longer shelves, **See all** opens the full collection as a grid in the same pane. **Back to Shop** returns to the shelf. Direct links to curated shelves still open at `/shop/shelves/<id>`. Turn off **Show this shelf** to prepare one before people see it. Empty shelves, and items that are hidden or need a review, stay out of the Shop.

Each banner has its own headline, image and visibility. Set **Opens when clicked** to **Shop item** to open a plugin, connector or prompt, or **Web page** to open a web address in a new tab. If a linked item leaves the Shop, the banner stays visible and its link is removed until the item returns. Choose bundled artwork or select **Upload your own image**. PNG, JPEG and WebP images up to 1 MiB and 4096 pixels per side are supported. Wide images work best because the banner crops to fit. **Replace image** previews another file. **Remove image** restores the selected preset. Save to publish either change.

You can place several banners between shelves. Drag the six-dot grip and drop the row in the marked gap. You can also focus the grip and use the arrow keys. After you reorder a section, the preview briefly outlines it.

The preview labels hidden sections and shelves waiting for items. Visitors see visible banners and populated shelves, followed by the catalog. **Discard changes** restores the saved layout in the editor and preview. **Cancel** in the confirmation keeps your draft.

### Categories and tags

**Admin → Shop → Categories and tags** controls the names and order used by your site. Each plugin starts in the category its developer chose. Set its **Category** or add **Tags** to organize it differently here. Prompts and connectors use the same categories and tags. Categories and tags can be renamed and reordered. Those with no visible items do not appear in the Shop.

If another admin saves first, your save is refused and you can load the latest version.

### Closing, backup and rollback

Closing the storefront stops new claims. Existing offers, personal rights, and access rules continue to apply. Back up and restore Shop records with the rest of admin data. Storefront and library writes can resume after a stopped writer or a restore because the operating system releases their locks when the process exits. Use managed `rollback` to return to a previous release with its matching data snapshot.

See [Install and manage plugins](/documentation/plugins/install-and-manage) for site and workspace controls.
