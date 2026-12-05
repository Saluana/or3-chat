# Basic Auth Provider (`or3-provider-basic-auth`)

Setup and operating guide for the default-stack auth provider.

Managed installations use the fixed profile in [Set up Cloud](/documentation/cloud/setup). The install commands and manual settings below are for editable source deployments; install only the providers your source configuration selects.

## What It Provides

- SSR auth endpoints for sign-in/sign-out/session/refresh.
- Self-service registration endpoint (`POST /api/basic-auth/register`) when registration mode allows it.
- Failed registration, including rejected cross-origin requests, preserves existing login cookies.
- Local account storage (provider-managed DB).
- Session tokens for server-gated routes (`can()` enforcement remains in core routes).
- Provider auth UI adapter registration (when the provider package is installed).

The auth UI adapter supports both sidebar surfaces. Desktop/rail usage keeps
the compact Account/Login tile; the mobile More sheet requests
`layout="more-sheet"` and receives a full-width row matching Connect and the
System actions. The signed-in Account row still opens the provider menu.

After sign-in or registration, the host loads the canonical workspace session.
If that service is unavailable, a persistent **Unable to load your account**
notification offers **Retry**. Retry keeps the accepted credentials and loads
the session again; when the service recovers, the account and workspace open
without creating another account or submitting the password again. A rate-limited
auth-change refresh shows **Too many requests** and enables retry when the server's window
ends. Basic Auth 0.0.21 reports a failed session probe as indeterminate. Before
clearing local data, the host verifies sign-out with two fresh session checks.

For local Convex development, keep the local Convex backend running alongside the app.

## Lock page

With `OR3_AUTH_LOCK_PAGE_ENABLED=true`, `/welcome` shows the branded lock page.
The updated Basic Auth component accepts an email address and opens the existing
Create Account dialog with that address filled in. **Existing account? Sign in**
opens the password sign-in dialog with the same address. When registration is
disabled, **Continue with email** opens sign-in instead. Invite-only registration
still requires a valid invite; invite links continue to open registration with
their token filled in. Safe `next` redirects preserve the destination's query and
fragment. Accounts that authenticate but lack workspace access see the host's
access explanation and account controls; session failures offer a retry.

On mobile, the email field keeps its accessible label while showing an envelope
icon and placeholder, followed by the primary button and an OR divider. The host
provides the responsive cloud artwork, curved card, and handwritten captions.
Its footer includes handwritten **Learn more** and **GitHub** links to
`https://or3.net` and `https://github.com/Saluana/or3-chat`, opening in new tabs.

The Create Account dialog carries the same cloud-and-bird artwork, with the
configured site logo, theme-aware colors, labeled fields with icons, and an
inline **Already registered? Sign in** link. It scrolls on short screens and
stacks its actions on mobile. Decorative artwork is bundled with the provider;
registration, password validation, and invite-code handling are unchanged.
Source development needs a rebuilt provider, and published installations need
an updated provider release to receive the redesigned dialog.

The **Welcome back** sign-in dialog uses the same branding, with a blue bird
seated in clouds, a matching light/dark illustration, larger labeled email and
password fields, and an inline **Don’t have an account? Create account** action.
Its desktop layout follows the welcome artwork; phones and short screens keep
the controls reachable by scrolling when needed. Keyboard focus, dismissal,
email prefilling, invite handoff and credential submission retain their existing
behavior, and sign-in errors are announced to assistive technology. The images
are bundled with the provider, and only the active theme's artwork loads.

The email entry requires the updated Basic Auth provider build. Source development
rebuilds the sibling provider through `bun run dev`; deployments using the currently
pinned provider retain its Sign in button inside the new layout until the provider
update is published and pinned. See [Configuration reference](/documentation/cloud/config-reference)
for lock-page enablement and custom adapters.

## Install

```bash
bun add or3-provider-basic-auth
```

Local sibling package:

```bash
bun add or3-provider-basic-auth@link:../or3-provider-basic-auth
```

## Required Config

```bash
SSR_AUTH_ENABLED=true
AUTH_PROVIDER=basic-auth
OR3_BASIC_AUTH_JWT_SECRET=replace-with-32+-char-random-secret
```

Recommended first-boot bootstrap credentials:

```bash
OR3_BASIC_AUTH_BOOTSTRAP_EMAIL=admin@example.com
OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD=replace-with-strong-password
```

The bootstrap account is ready before the server accepts requests. Existing
accounts are preserved on restart; changing the bootstrap password does not
reset them. If account creation fails, startup stops instead of accepting
requests with an unusable first login.

Optional refresh/session tuning:

```bash
OR3_BASIC_AUTH_REFRESH_SECRET=replace-with-a-different-random-secret
OR3_BASIC_AUTH_ACCESS_TTL_SECONDS=900
OR3_BASIC_AUTH_REFRESH_TTL_SECONDS=2592000
OR3_BASIC_AUTH_DB_PATH=.data/basic-auth.sqlite
```

Registration controls (core auth policy):

```bash
# open | invite_only | disabled
OR3_AUTH_REGISTRATION_MODE=open

# required for invite_only mode
OR3_AUTH_INVITE_TOKEN_SECRET=replace-with-long-random-secret
OR3_AUTH_INVITE_TOKEN_TTL_SECONDS=604800
```

## Security Notes

- Use long random secrets for `OR3_BASIC_AUTH_JWT_SECRET` and `OR3_BASIC_AUTH_REFRESH_SECRET`.
- The provider validates both secrets in strict mode. The wizard copies the JWT secret into the refresh-secret setting when a separate value is not entered.
- Keep bootstrap credentials only for initial provisioning. Rotate/remove afterward.
- `OR3_BASIC_AUTH_ROTATION_GRACE_MS` defaults to `30000`. During this window, concurrent tabs recover the same session using the previous refresh cookie and its matching HttpOnly `or3_refresh_proof` cookie. Existing active sessions receive both cookies on their next refresh.
- `OR3_BASIC_AUTH_RATE_LIMIT_BACKEND=memory` is intended only for single-process development; keep the default SQLite backend for clustered deployments.
- Set `OR3_AUTH_AUTO_PROVISION=false` for closed deployments.
- Whenever a token is present, registration verifies its signature, expiry, persisted status/token hash, and normalized email before creating the Basic Auth account or session, including in open mode.
- The selected sync provider must implement atomic invite provisioning so internal user creation, auth mapping, workspace membership, and invite consumption either all commit or all roll back.
- Keep `Cache-Control: no-store` on auth/sync/storage routes (core handlers already enforce this pattern).

## Signup invite retries

The updated provider passes both signup and team tokens through registration. A signup invite gives the recipient a private owner workspace. A team invite grants the selected team role and starts the user in their private workspace. The workspace switcher opens the team. API callers that explicitly select the team with `x-or3-invite-token` can start in the shared workspace. The explicit request-body token takes priority, followed by the host's header, HttpOnly cookie, query, and same-origin Referer precedence. This applies in both open and invite-only registration. Signed team links survive sign-in redirects in both modes. If a different account registers on an open instance, the host clears the retained team-link cookie and applies ordinary open registration. An explicitly submitted invite must match the registering email.

If credential creation succeeded before canonical acceptance, use **Already registered? Sign in**. The existing account ID is retained. A manually pasted replacement code or signed link token is verified against the signed-in email and handed to the canonical store through the existing HttpOnly cookie; a stale cookie cannot override it. Credentials without accepted canonical provisioning cannot access protected sync/storage resources. There is no credential repair worker or account deletion step.

These changes are available with `or3-provider-basic-auth@0.0.13` or later. The 0.0.11 release’s link handoff alone does not provide signup-invite retries.

## Verification Checklist

- `GET /api/auth/session` returns an authenticated user after login.
- `POST /api/basic-auth/register` creates an account when registration mode allows it.
- Garbage, expired, consumed, revoked, and wrong-email invites are rejected without leaving an account or session behind.
- An invite link must lead to completed registration on desktop and mobile, with the private owner workspace (signup) or invited workspace and role (team) still present after reload. Test the complete journey, including links carried by the host's invite cookie and manually entered replacement tokens.
- Access token expiry triggers refresh and does not silently break background/sync routes.
- Logout invalidates local session state.
- Workspace-scoped routes still require `can()` authorization.

Source contributors can exercise that complete journey with
`bun run test:e2e:sign-in-gate -- --grep 'completes invite-only sign-up'`.
The harness uses disposable accounts, databases and storage and saves browser
traces, screenshots and a signup receipt. Release evidence must use the exact
published provider version; rebuilt local provider output is pre-release proof.
Invite-link handoff requires `or3-provider-basic-auth@0.0.11` or later.

The client status and silent-refresh recovery adapters activate only when SSR
auth selects Basic Auth, so installing multiple auth packages does not replace
another provider's session behavior.

## Related

- [Choose and wire providers](/documentation/cloud/providers)
- [SQLite](/documentation/cloud/provider-sqlite)
- [Filesystem](/documentation/cloud/provider-fs)
- [Accounts and access](/documentation/cloud/auth-system)

New signup invitations use eight-character codes, displayed as `K7MP-4X9Q`, with clickable links still available. Lowercase, spaces, and the dash are accepted. The host checks the keyed code hash, intended email, expiry, and pending status before credentials are created, and repeats validation during atomic acceptance. Older signed links still work. A replacement code passed through **Already registered? Sign in** uses the same checks before handing off to the canonical session.

## Share a workspace template

On a Basic Auth deployment using SQLite, open **Dashboard → Workspaces → Share as template** from a workspace you own. The publishing screen shows a live preview of the signup page with **Edit page**, beside **What’s included**, the **Public link** and one **Publish** or **Update page** button; on phones they stack, with the button pinned at the bottom. Under **What’s included**, choose the **Workspace theme** people will get. **Plugins & tools** opens a picker for built-in tools and plugins. Search by plugin or tool name, sort alphabetically or with selected items first, and filter by category when plugins are installed. Use **Select all** or **Clear all** for the full list. With a search or category filter applied, **Select results** and **Clear results** act on the matching items. Switch plugins on or off, and expand groups with multiple tools to choose individual tools. **Reset** restores the selections you had when you opened the picker. These selections apply to the template. Selected plugins that are no longer installed show a short warning with **Remove**. **Connectors** and **System prompts** have their own lists. Select **Edit page** to change what visitors see. Click any text to change it (Escape or Enter finishes a field), including the title, headline, introduction, byline and sign-up button. Select the workspace icon or a highlight icon to choose a symbol or upload a JPG, PNG or WebP (uploaded icons are center-cropped to a square), and use the cover, screenshot and item controls that appear on hover; use **Image position** to choose what stays visible on phones. Under **Header style**, choose **Banner** for an image strip, **Full image** for a title over the image, or **Simple** for an icon and title. Use **Add section** between sections or **Add a section** at the end to place up to eight sections: **Features**, **Screenshots**, **How it works**, **Testimonials**, **Text**, **FAQ**, **Call to action**, or **About OR3**, a short explanation for visitors who have not used the app. A new template starts with features, how it works, about and call-to-action sections. Tools appear as public highlights when you choose to feature them. Hover a section to move, remove or recolour it (plain, tinted or accent background); **Undo** in the notice restores a removed section. Drag sections and items by their grip to reorder them, or focus a grip and use the arrow keys. Each features section holds up to eight highlights: use **Write your own** or choose an included item. **Undo** and **Redo** (or Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z outside a text field) step through page changes. Unpublished changes are saved in this browser only and restored the next time you open the editor, with an option to discard them. Switch to **Preview** to see the page without editing controls and empty sections, **Fit** to see the whole page at once, zoom in or out, or change the device width, then publish from the same view. On the publishing screen, when one issue blocks publishing, **Review** takes you directly to the field or control that fixes it. When several issues are present, **Review** opens the list so you can choose which one to fix first. In **Page colours**, headings that are hard to read show **Low contrast** with **Fix contrast**. Screenshots can be animated GIF or WebP clips up to about 1 MB. Shared links preview with the title, headline and cover. A live link shows its visits, sign-up button clicks and workspaces created beside **Live**; hover the line for the new-account count. Use the copy button in the link field, **Open page** or **Share**. The image meter counts uploads against a shared 4 MB page limit, with room reserved for the rest of the template. If an upload would exceed that limit, use a smaller file or remove another image.

The first time you select **Publish**, a full-screen preview shows what visitors will see. Choose **Edit page** to make changes or **Publish** to make the link live. After the first publish or a republish, the sharing dialog opens with **Copy link**, Facebook, X, Pinterest and LinkedIn. On narrow screens it opens from the bottom. Use **Share** on an already published template to reopen it.

If a selected plugin or connector becomes unavailable, choose **Remove unavailable items** in the editor before publishing again. Removing items from the setup also removes their linked highlights from the landing page. Custom highlights stay on the page.

You can also ask a regular chat in a workspace you own to prepare a template. Chat can draft the landing page and select from the workspace’s available themes, plugins, tools, connector presets and saved prompts. The draft stays on the device. The chat card previews the page and opens the visual editor through **Edit page**. To go live for the first time, choose **Publish**, review the page and included items, and select **Publish** in the preview. Chat has no tool that can make the link public.

In **Edit page**, use the layout button in a section’s toolbar to switch between feature cards, a list or alternating rows, numbered steps or a timeline, screenshot arrangements, and testimonial cards or one quote at a time. **Duplicate** copies a section with its content. **Image and text** pairs an image or animated GIF with a paragraph on either side. **Example chat** shows an editable question and sample answer. You can explicitly copy an included saved prompt into the public question. Select words in an introduction, text section, image paragraph or call-to-action paragraph to apply bold, italic or a web link.

Open **Header settings** on the page to adjust alignment and height, dim a cover, or pick a gradient or pattern for an empty cover. The optional second button scrolls to a section you choose. Use **Page colours** in the toolbar to set the accent, page background, card background, headings or primary buttons. Pick a swatch, or select **Custom** to open the colour picker and hex field. **Theme default** restores the inherited colour for that element. Page colours affect the signup page only. The workspace people receive uses the selected **Workspace theme**. If a heading colour is hard to read, select **Fix** to choose a readable colour. With no cover photo, **Header settings → Header colour** changes the backdrop beneath the gradient or pattern. In a section’s paint-bucket menu, choose **Custom** for a background colour. Call-to-action sections let you colour the panel directly. **Page style** in the editor toolbar sets a light, dark or visitor-controlled theme and a bundled font pairing. Visitors can read examples and follow section links before signing up.

A visitor who registers through the link opens their configured first workspace. Someone with an existing account confirms before OR3 creates a separate workspace. Only the selected configuration travels with the template. Chats, documents, uploaded files, API keys and connector sessions stay in their original workspace. Recipients can edit their copy independently. Setup uses the currently installed source plugin or the site-approved managed release. Managed plugins still require the site’s current grants for new workspaces. If a plugin needs review, the landing page shows its name and directs the recipient to **Dashboard → Marketplace**. When they share their copy as a new template, its inherited tool selections are used as the starting point.

Owners signed in to the site admin dashboard can publish official short links such as `/s/landscaping`. Before publishing, the link field shows a fixed workspace-specific suffix. Hover over the field to see the full address when the prefix is shortened. The editable part follows the page title until you edit the link. For a live template, open the **⋯** menu beside **Public link** and choose **Change link…**, then confirm to take the current link offline, enter a new link and publish again. Choose **Unpublish…** from the same menu, or **Unpublish** in the visual editor, then confirm to take the link offline. The editor keeps the saved page, link, and workspace setup so you can republish later. The link and its images are unavailable while unpublished or while the source workspace is deleted. The publishing screen also shows the signup count. Site admins can disable sharing under **Admin → Workspaces** for the source workspace. Referral counts track new registrations.

If another tab publishes, updates, or unpublishes the template while you have it open, reload the page to review the latest version before trying again. The publish and unpublish APIs require the `revision` from the editor response or the most recent successful mutation. Use `null` to publish a workspace’s first template.
