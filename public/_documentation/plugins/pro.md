# OR3 Pro for a self-hosted site

You host, secure, maintain and back up OR3 Chat. OR3 provides software distribution and product support. Pro includes no hosting, third-party purchases or model credits. Check Marketplace for availability, current releases and free alternatives before deciding. The terms below do not indicate that checkout or any particular package is live.

## What you keep

- **US$149 once** covers one production site, unlimited members and workspaces, and its development and staging environments. Each additional production site needs its own purchase. The first 12 months include new releases and priority support.
- **US$49 optionally** buys another 12 months manually. There is no automatic renewal. Renew early to extend from the existing end date. After a gap, confirmed renewal includes the current catalog, releases from the gap and 12 months from confirmation. You pay nothing for skipped years.
- Keep eligible official plugins and portable apps first published **strictly before** the exact cutoff shown for the site, including versions published before purchase. Even after coverage ends, you can save and install an eligible version for the first time. Safety and compatibility checks still apply.
- After priority coverage ends, seek billing, safety or purchase recovery help through Marketplace. Include the site and order reference, never credentials or pairing codes.

Members never need to buy Pro. Free tools remain free. Personal Plus and individual purchases keep their own terms in [Marketplace library](/documentation/plugins/library). Developers can publish without paying for Pro. Buying it gives no review priority and changes no signing requirements.

## Pair the server

1. Run Chat with persistent admin and extensions storage. Set `OR3_MARKETPLACE_REGISTRY_ORIGIN` to the trusted HTTPS Marketplace origin and `OR3_LIBRARY_LINK_SECRET` to a stable private server key. Configure trusted release keys in `OR3_MARKETPLACE_RELEASE_KEYS`. Restart Chat.
2. As site admin, open **Admin → Shop → OR3 Pro**. Enter a **Server label**, select **Environment** and choose **Start pairing**. Pair development and staging separately against the existing production site for access to the same releases.
3. Choose **Open Marketplace**. Have the payer enter the unexpired code, compare the label and environment and confirm the intended site. If anything differs, **Cancel pairing** and start again. Return to Chat and choose **Refresh status**. Pairing makes no purchase.
4. For a new purchase or **Review renewal**, check the site, dates, tax, total and refund terms in Marketplace. If confirmation is pending, refresh the order status before paying again. A failed payment adds no coverage and leaves previous valid rights intact. Check the same order with the payer before retrying.

## Approve each version

1. Under **Included versions**, check the site, release and compatibility. Choose **Save for review**. For an existing acquisition use **Previously saved → Review saved version**. Saving alone neither installs nor lists a package.
2. Review the license, permissions, dependencies, costs and Shop access. Select a workspace if prompted. For a new listing, check **I approve this version for this site** and choose **Add to Shop**. Verify installation and listing before repeating for another tool. Manage existing listings in **Shop → Plugins**.
3. Have a workspace owner finish setup in **My plugins**. Check access as a member using [Shop](/documentation/plugins/shop). Disconnection or lapse alone leaves listings, choices, settings and data intact. New eligible members can still add locally available tools.

Stop on a blocked, withdrawn or unverified release. A designated critical fix for an affected supported version can be reviewed after lapse without renewing or unlocking other updates. Check advisories and test retained versions on staging before upgrading Chat. For unknown or incompatible versions, keep the tested host and matching snapshot until a compatible option is verified.

## Check before upgrading Chat

In **Admin → Shop → OR3 Pro**, expand the Chat result beside an included or saved version. It shows the running Chat package version, test date and setup, required changes, permissions added or removed, and recovery steps. Current recommendations appear during support. Historical results, safety warnings and recovery steps remain available after support ends.

1. Leave **Target Chat version** at the running version to check your installed Pro packages, or enter the exact planned Chat package version, such as `0.1.145`. Select **Check upgrade**. This only reads reports. It changes no software or permissions.
2. Use **Check more reports** if needed. Match each installed version to its result. **Test passed** applies only to that exact build, Chat version and test setup. A failed test, an untested combination, missing evidence or an unavailable report means you should pause. A similar version number proves nothing. Follow safety holds even if a past test passed.
3. Back up the current installation as described below. Test restoration and the proposed change on staging, including member access. If the upgrade fails, pause writes and restore the last safe Chat build, packages, settings and matching data together. Protect newer data before restoring.

## Writing desk

Use this walkthrough when both tools are available. It needs no model key or model calls.

1. As owner, review **Prompt Workbench** and **Document Utilities** separately using the steps above, or find free public releases under **Shop → Plugins**. Choose **Free** for this exercise. Both request document and settings read/write access and HTTP network access. Workbench also requests storage access for presets. Check each request before approval.
2. As a member, open **Plugins → Shop** in the test workspace. Find each listing and choose **Get** if needed, then **Open**. If setup is required, ask the workspace owner to finish it in **My plugins**. Leave **Default template** blank and **Default transformation** at outline.
3. Open **Prompt Workbench**. Enter `Edit for clarity: {{draft}}` in **Prompt template** and select **Update preview** to expose the variable. Set **draft** to `We will meet on Monday.` and update again. Expect `Edit for clarity: We will meet on Monday.` Enter `Clarity` in **Preset name** and choose **Save preset**.
4. Open **Document Utilities** and paste these two lines into **Selected content**.

   ```text
   # Meeting
   We will meet on Monday. Bring notes.
   ```

5. Choose **Outline (offline)** under **Transformation** and select **Transform**. Check for two items, “Meeting” and “We will meet on Monday.” The outline keeps the first sentence of each line. Review it before choosing **Create document** with write permission. Verify both bullets in the new document. The original stays untouched. **Replace selected document** requires separate confirmation.

**Run with AI** and model-backed transformations can send text to a provider and incur separate charges. Check the approved model, displayed prices and data policy first.

## Back up and restore

1. After a verified download, record the Chat version, site, acquisition and release IDs, plugin version and digest independently. Match them to the receipt in `$OR3_EXTENSIONS_ROOT/.pro-evidence/<acquisitionId>/evidence.json` (default root `./extensions`). If missing, review the exact saved version again while connected.
2. Keep the trusted registry origin and release keys separately. While connected, save the registry’s `/api/v1/catalog/trust/receipt-keys` response as protected `receipt-keys.json`. Refresh it when key status changes. Never trust keys supplied by a package.
3. Pause writes and package operations. Encrypt a consistent snapshot of the full extensions volume including hidden files, admin and Shop data, provider databases, workspaces and file storage. Protect configuration, instance ID and credentials separately. Keep the pre-upgrade snapshot.
4. Copy only `package.zip` and `evidence.json` from that acquisition into a new private export directory. From the matching prepared Chat checkout with Node 24.22.1 and trusted registry settings exported, set the paths and expected IDs below. Use the installed extensions root for `ROOT`.

   ```sh
   TSX_TSCONFIG_PATH=tsconfig.eslint.json node --import tsx scripts/cli/verify-pro-backup.ts \
     "$EXPORT" "$TRUST/receipt-keys.json" "$SITE" "$ACQUISITION" "$RELEASE" "$ROOT"
   ```

5. Save the successful result. Rehearse with Chat stopped on an isolated host, restore the matching snapshot and secrets, disable outbound connections and repeat against the restored root. Require `installedChecked: true` and matching digests. Stop on mismatch. Start the matching Chat version and check the listing, permissions, a record and an attachment. Offline checks establish historical identity only. They cannot detect later revocations or authorize installation.

For a move, rebuild or domain change, pair with the **existing site** without repurchasing. Use **Replace connection** for an existing link. Have the payer verify the old connection is revoked in Marketplace, especially if disconnect was unconfirmed. Open **Previously saved** to find saved versions without entering receipt IDs. Even after a refund or while a purchase is under review, you can review and reinstall safe saved versions. You cannot save new ones during that time. If Marketplace is offline, reconnect and refresh status before trying again.

For a hidden listing, review the exact version, approve it and choose **Install and keep hidden**. This also works when the local package is missing or you need to return to a previous version. Existing member access decisions stay in place. Review visibility separately in **Shop → Plugins**.

Restore data separately from a compatible snapshot. A ZIP alone cannot restore data. Never overwrite newer data or force a package pointer change.

### Recover a receipt after a signing-key incident

If verification reports a compromised receipt key, preserve the old export. The warning applies to every ID with the same public key, including retired keys. Keep the complete receipt key list for offline checks. Give Marketplace support the site, release and acquisition IDs from your independent records. Never send a bearer token or private key. A verified replacement covers the same acquisition and does not require renewal or another payment.

Use a Chat version that understands replacement attestations. Reconnect to the same site, open **Previously saved** and review the exact version again. The old review proof no longer applies. After download, back up both files in the evidence directory again. Keep the original receipt and its nested `replacement` together. Refresh the trusted receipt key list separately and repeat the backup check above. An offline check only knows the key status in that snapshot. If a replacement key is compromised, repeat recovery. A replacement cannot clear a release safety block.
