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

## Open registration with optional email

Open registration works without an email service. The server chooses how new accounts sign up.

- **No verification plugin** — choose a username and password. Usernames are case-insensitive and contain 3–32 ASCII letters, numbers, dots, underscores or hyphens, starting with a letter or number. An optional contact email is stored separately in the provider database. It can be shared by multiple accounts and grants no login, recovery, linking or workspace rights.
- **Verification enabled** — enter an email and password, then the eight-digit code sent by the plugin. The code expires in 15 minutes and allows five guesses. The provider creates credentials and a session only after confirmation. If delivery fails, retry later. An outage keeps verification required.
- **Invitations** — a valid, email-bound code still works without a mailer. Administrators can deliver it privately. A manually shared invitation authorizes that signup and does not establish independent mailbox ownership. An optional contact address cannot redeem an invitation.

Existing users keep their login and internal ID even after the mail configuration changes. Existing email logins are preserved without retroactive verification. Treat any disputed legacy address as an account recovery issue. Verify the user independently before administrative recovery. Never transfer a workspace on the strength of a contact address.

The enabled site-wide Cloudflare invitation plugin supplies verification automatically. Custom mail integrations can implement [signup verification delivery](/documentation/hooks/reference#signup-verification-delivery). An invite-only listener continues to handle invitations alone. Upgrade the host and Basic Auth provider together and back up the provider database before upgrading.

## Lock page

With `OR3_AUTH_LOCK_PAGE_ENABLED=true`, `/welcome` shows the branded lock page.
The updated Basic Auth component accepts a username or email and opens the existing
Create Account dialog with the login filled in. **Existing account? Sign in**
opens the password sign-in dialog with the same login. When registration is
disabled, **Continue** opens sign-in instead. Invite-only registration
still requires a valid invite; invite links continue to open registration with
their token filled in. Safe `next` redirects preserve the destination's query and
fragment. Accounts that authenticate but lack workspace access see the host's
access explanation and account controls; session failures offer a retry.

The server renders the login form, so it is usable at first paint. A tap on
**Continue** or **Sign in**, or Enter in the login field, made while
the app is still loading is acted on once the provider's form takes over: the
first action runs once, with the typed address and keyboard focus kept. Later
taps during loading are ignored. The action is held only in page memory; the
address never reaches the URL or browser storage. If the visitor is typing in the
form when the app loads, the handoff waits until they act, so a phone keyboard
stays open. This uses a small inline script in the page head, as the theme and
session start-up already do. If the Basic Auth provider's form is not installed,
the page says that sign-in is unavailable.

On mobile, the login field keeps its accessible label while showing a user
icon and placeholder, followed by the primary button and an OR divider. The host
provides the responsive cloud artwork, curved card, and handwritten captions.
Its footer includes handwritten **Learn more** and **GitHub** links to
`https://or3.net` and `https://github.com/Saluana/or3-chat`, opening in new tabs.

The Create Account dialog carries the same cloud-and-bird artwork, with the
configured site logo, theme-aware colors, labeled fields with icons, and an
inline **Already registered? Sign in** link. It scrolls on short screens and
stacks its actions on mobile. Decorative artwork is bundled with the provider;
password validation and invite-code handling are unchanged.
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

On mobile, open the sidebar and tap **More** to access the invitation form.
Source contributors can follow the invite checks in `docs/releasing.md`.
Run desktop and mobile separately so they each get a fresh rate-limit window.
The harness uses disposable accounts, databases and storage. Keep browser
traces, screenshots and signup receipts from the exact published provider
version used by the host.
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

For shareable signup pages, see [Workspace signup templates](/documentation/cloud/workspace-templates).
