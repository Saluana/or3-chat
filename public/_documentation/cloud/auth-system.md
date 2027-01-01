# Accounts and access

Cloud login verifies who you are; workspace membership and permissions decide what you can do. OpenRouter authorization and the deployment admin panel use separate credentials. This page explains the distinctions for both Basic Auth/SQLite and Clerk/Convex deployments.

## Sign in, invitations, and workspaces

Managed Cloud uses Basic Auth and invite-only registration. Sign in with the bootstrap account. In **Admin → Registration → Invitations**, invite someone to use the instance: acceptance creates their own private workspace with them as its sole owner. To share an existing workspace, use its **Team invites** controls and choose a membership role. A signed team link survives sign-in redirects and admits its named recipient. The new user starts in their own private workspace and can open the joined team from the workspace switcher. On a source deployment, provisioning depends on `registrationMode`, `autoProvision`, and the workspace store: first login does not universally create a workspace.

**Admin → Registration → Settings** offers **Open registration** (anyone can create an account), **Invite only** (new users need a valid invitation), and **Registration closed** (no new accounts, even with an invitation). Existing users can sign in in every mode. Saving updates `OR3_AUTH_REGISTRATION_MODE` through the lifecycle controller's authoritative configuration file. The page distinguishes saved and active policy; applying a saved revision requires a verified replacement boot. Conflicting external overrides require setup.

The restart notice includes **Restart now**, using the shared super-admin confirmation and progress from Operations. Dashboard restarts require `OR3_ADMIN_ALLOW_RESTART=true` and a supported dev supervisor or managed operator. Current policy refreshes after verified recovery without forcing a page reload. See [server restarts](/documentation/cloud/operations) for wait/cancel behavior, supported providers and recovery.

Invitation setup status appears in Settings. Invite only cannot be saved until the invitation signing secret is configured in the running server; [complete setup](/documentation/cloud/environment-reference#invite-signing-setup) and restart first. The secret itself is never returned to the browser. Invitations remain available in every mode; when registration is closed, the tab explains that invitation recipients cannot create accounts yet. The former `/admin/signup-invites` URL redirects to the Invitations tab.

The super-admin-only `GET /api/admin/registration` returns `currentMode`, `savedMode`, `restartRequired`, `inviteSigningConfigured`, `savedRevision` and the application capability. `POST /api/admin/registration` requires `{ "mode": "open" | "invite_only" | "disabled", "expectedRevision": "…" }` with the normal mutation intent and same-origin checks. Stale revisions are refused; saves do not change active policy.

When SSR auth is on and guest access is off, the chat composer shows "Sign in to start chatting" to a signed-out visitor. Sending or clicking an empty-chat card opens the provider's existing sign-in dialog directly on desktop and mobile, without sending a message or creating a resource. Signed-out visitors see all configured cards; disabled features and signed-in read-only permissions still apply. Static and local builds, and guest chat, keep their existing OpenRouter connect flow.

Auth UI adapters can register `openSignIn(): void` for a provider-managed dialog (Clerk), or `signInComponent` for a Nuxt UI overlay (Basic Auth). The component receives `open` and `modalOnly: true` and emits `close` and `after:leave`. Basic Auth reuses its existing sign-in, registration, and invitation flow. Updated hosts require rebuilt auth providers for this direct entry point; installing the host alone does not add the provider capability.

Invite links (`/?invite=TOKEN` from the admin invitation flow) keep the token when the root page becomes `/chat`. In open and invite-only registration, the server retains valid signup and team tokens in the HttpOnly `or3_invite_token` cookie until the invitation expires (`server/middleware/invite-link.ts`). Session resolution reads it for a user it has not seen before and clears it when the invite is accepted, so providers whose sign-up happens in their own UI (Clerk) need no invite code, and a redirect or new tab after sign-up does not lose the invite. The Basic Auth provider also reads the link from its account control and opens registration with the token filled in (on mobile, when the visitor opens More). Signed-out mobile visitors on an invite link are told where to find Login.

A user can belong to multiple workspaces. Each request resolves one active workspace and its membership role. Switching workspaces refreshes the session and switches the browser's Dexie database to `or3-db-${workspaceId}`. It does not merge or delete the old workspace data.

**Manage workspaces** can show a cached list for your account while it refreshes. Use **Retry** if the refresh fails. To import local data, first select a workspace where you are an owner or editor. The app checks that your session and open database match that workspace and asks you to confirm its name. The originals stay on this device.

Device-only keys, cached workspace lists and sign-out preferences stay out
of the import. If a workspace change succeeds but the list or session cannot
refresh, use **Reload** to check the result before repeating the action.

The store honors `users.active_workspace_id`. Workspace switches are coordinated across tabs using a monotonic revision, so a late response cannot commit an older selection. If data looks empty after login or switching, check the resolved workspace before resetting local storage.

Background jobs remain tied to their original workspace when you switch. Reading their status or stream requires current membership there; stopping them requires an editor or owner role there. Open streams recheck membership through their existing reconciliation loop and close when access is revoked. Jobs without a recorded workspace cannot be accessed safely and are denied.

A signup invite never joins the inviter’s workspace or copies its data. If Basic Auth credentials were created but signup was interrupted, choose **Already registered? Sign in** with the same email and password. Keep the valid invite, or paste a replacement from an administrator. Revoking an invite does not delete credentials. Provider credentials alone do not grant access to protected OR3 data.

New signup invitations use eight random letters and numbers, displayed as `K7MP-4X9Q`. **Registration → Invitations** shows **Copy code** and **Copy link**; both admit the same recipient. Codes accept lowercase letters, spaces, and the optional dash. Links fill in the code automatically. Previously issued signed links remain valid until they expire or are revoked.

The server stores only a keyed hash of each code, using `OR3_AUTH_INVITE_TOKEN_SECRET`; neither the code nor the link can be retrieved from history. Short-code lookup shares a limit of 20 requests per minute per IP across links, registration preflight, sign-in handoff, and session provisioning. Existing registration/sign-in/session limits also apply. Email binding, expiry, revocation, and atomic single-use acceptance still apply. Rotating the secret invalidates existing codes and signed links.

After a signing-key rotation, open registration clears a rejected invitation saved in the browser, including an explicitly selected team invitation. Retry signup to continue under the current registration policy.

The Basic Auth registration form calls the invitation field **Invite code** and prompts **Paste invite code**. Opening an invite link fills in the code for you.

If a valid, unexpired invitation is for a different email, registration asks you to check for typos or use the email that received the invite. It does not reveal the intended address. Invalid or expired codes instead prompt you to check the link or ask for a new invitation; a missing required code prompts you to enter one. Rejected attempts preserve the form and do not create credentials or accept the invitation, so you can correct the email or code and try again. Email matching ignores capitalization.

Basic Auth registration and password changes show **Use at least 8 characters**. If a password is too long, the form asks you to shorten it. Password limits still apply, including when using emoji or other characters that take more storage space.

Updated Basic Auth providers limit credential request bodies to 16 KiB before
parsing JSON or form fields. Oversized requests return HTTP `413`, including
chunked uploads without a declared size. This protection requires the updated
provider package; a host-only update does not replace the installed provider.

## Two user identifiers

| Identifier | Used for |
|---|---|
| `session.providerUserId` | External provider identity and provider-level cache keys |
| `session.user.id` | Canonical internal OR3 user, membership, sync/storage authorization, notification scope |

The selected sync backend implements `AuthWorkspaceStore` for internal users and workspaces. The auth provider verifies external identity; it is not a second workspace database. This store is required even when sync transfer is disabled.

During open registration, two requests can miss the same initial identity lookup. The SQLite and Convex workspace stores report `createdUser` from the atomic identity write so only the request that inserted the account emits `auth.user:action:created`. Stores that omit this optional field retain the earlier lookup-based behavior.

Direct workspace creation, restores into a new workspace and new copies from template links share a default limit of 10 attempts per account per minute on each server process. A throttled request receives HTTP 429 and a `Retry-After` header.

## Roles and permissions

| Workspace role | Permissions |
|---|---|
| owner | Read/write workspace data, manage workspace settings, users, and plugins |
| editor | Read/write workspace data |
| viewer | Read workspace data |

For a viewer, the chat composer and document editors are read-only and say so, because the server refuses their writes. This is a convenience; the server still enforces the role.

Server handlers use `can()` or `requireCan()` for resource authorization. Authentication alone is insufficient: membership, resource ownership, capability policy, and optional constraints can deny a request. The [capability matrix](/documentation/cloud/capability-matrix) lists operation-specific requirements.

Entitlements are separate plan/feature flags resolved by a registered backend resolver and cached per request. With no resolver, entitlements are empty; a plugin policy requiring `paid` will deny access. [Plugin access policy](/documentation/cloud/plugin-access-gating) controls feature availability, while server permissions protect the underlying data. Hiding a button is not server authorization.

## Session resolution and refresh

The core server resolver in `server/auth/session.ts` verifies a registered provider session, maps the external identity through `AuthWorkspaceStore`, resolves active membership and role, and checks deployment-admin status. The result is cached on the current request. It does not directly hard-code a Convex workspace mutation.

Each server process also keeps resolved sessions for up to 60 seconds to avoid repeating identity and provisioning lookups. This cache never decides access on its own. Every reuse reads the member's current role from the workspace store, so removing or downgrading someone takes effect on their next request to any worker. A cached deployment-admin grant is checked again in the same way, so revoking it also applies on the next request. If the store cannot be read, the request gets a retryable `503`.

Sync, Home and model settings check membership again before returning data or handing a write to the provider. A request that was already waiting when access was revoked is refused.

Custom workspace stores should make `listUserWorkspaces(userId, workspaceId)` a fast, uncached lookup, because it runs on every authenticated request.

Permission invalidation also fences in-flight resolution: an older lookup cannot restore a revoked role in the shared cache. Resolution retries against the current revision and returns `503` if permissions keep changing during the bounded retries.

`GET /api/auth/session` keeps the `auth:session` budget for anonymous requests
(60 per minute per trusted client IP by default). Credential-bearing requests
first share a broader `auth:session:verify` ceiling (600 per minute per IP) so
unverified traffic cannot make unlimited calls to the identity provider. Only
a provider-verified identity enters the independent `auth:session:account`
budget (60 per minute per provider account); absent and invalid identities
still consume the anonymous budget. Request headers do not grant identity or
access. These are in-process limits; deployments still need an edge policy
appropriate for their traffic.

Responses remain `no-store` and rate limits return `Retry-After`. Background
signals share an in-flight refresh; when throttled, an open workspace stays
visible with its draft and retries after the server window. A throttled
navigation from that view is cancelled rather than granted using stale state.
New entry still requires an allowed session; protected server operations
continue to validate identity and permissions.

It returns an envelope with `session` and `appAccessAllowed`. Client code reads
it through `useSessionContext()`:

```ts
const context = useSessionContext();
const authenticated = computed(() => context.data.value?.session.authenticated === true);
await context.refresh();
```

During startup the browser gives session validation and provider recovery a shared 10-second deadline. If the connection stalls, the lock page offers its existing retry flow and the workspace data stays on the device.

Auth-provider client adapters signal sign-in and sign-out changes so the application refreshes its session and workspace scope. When the auth-change handler reloads after sign-in, it waits for the new page to publish the session and start sync. Confirmed sign-out, account switches, and workspace changes publish the new session before reload so local cleanup can run. Cross-tab workspace revisions refresh and publish the workspace in the current page before reload.

Provider SDK refresh and recovery belong in the client adapters. Before clearing local data on sign-out, the host requires two fresh signed-out checks. For Basic Auth, each check uses the session endpoint and treats a failed request as indeterminate.

Direct sync providers acquire provider-specific JWTs through `AuthTokenBroker`. Gateway providers call SSR endpoints that enforce `can()`; core should not reach directly into a Clerk SDK for tokens.

## Offline workspace access

After an online visit completes the app download, a returning browser can
open the last verified workspace in airplane mode. If the connection drops
during the first app download, keep the tab open rather than refreshing.
Chat shows an offline notice while disconnected. Chats, documents, drafts,
projects and file bytes already on the device remain available. Editing uses
the last verified role. The app keeps only the account and workspace scope
and local permissions needed to reopen it. Signing out clears that access.

Cloud sync and uploads resume after the app verifies the current account and
workspace again. If sign-in is needed, pending edits remain on the device.
Cloud model replies and remote-only files require a connection.

Site owners can set `OR3_OFFLINE_WORKSPACE_ACCESS=false` to require online
verification before reopening a private Cloud workspace. Devices pick up that
change on their next successful session check. Local-only installations can
continue to work offline.

### Signing out on shared devices

Use a separate browser or OS profile for each person on shared hardware. In **Dashboard → Workspaces → Manage Workspaces**, choose **Clear from this device** under **On sign out**. This removes browser copies associated only with your account, including unsynced changes and local drafts. Sync or export any work you need before signing out. The app retains workspace copies used by multiple accounts and older copies it has yet to associate with an account.

For a workspace set to clear, the browser also removes your local recovery
copies for document edits, Document AI instructions, inline message edits
and partial replies. Other accounts' recovery copies remain on this device.

For deployments where browser retention is unnecessary, set `NUXT_PUBLIC_CLEAR_WORKSPACE_ON_LOGOUT=true` in the deployment environment and reload the app after applying the configuration. On a managed install, run `stop` and then `start` with the exact installed Cloud CLI version so the container receives the new environment. The setting makes **Clear from this device** the default for signed-in workspaces without a saved choice. Explicit workspace choices still take precedence.

## OpenRouter is separate

Connect OpenRouter with OAuth PKCE or paste a supported key. Source code must use `persistUserApiKey()` to save browser keys in Dexie `kv`, update reactive state, and emit the connection signal. Authenticated keys retain their account owner; another account cannot hydrate them. Existing unowned keys must be entered again when accounts are enabled. Model catalog requests use the same canonical key.

Logout clears the browser key from memory before waiting for local cleanup and invalidates pending reads. Cleanup scrubs credentials from all enumerated retained workspace databases, independently of conversation retention settings. Reads and saves are scoped to the workspace database generation; delayed cleanup cannot erase a newly saved key. A direct account change also clears the previous account key, while a same-user workspace switch retains an already loaded personal key. Storage cleanup is best-effort if IndexedDB is unavailable.

Local mode can use the browser key directly. SSR mode forwards the key per request to the server stream route, unless the host supplies an instance key under its override policy. Plaintext user keys are not persisted as ordinary server configuration; durable background jobs can keep an encrypted credential envelope so work continues after detachment. Keep its encryption secret server-only. See [background execution](/documentation/cloud/background-execution) and [configuration](/documentation/cloud/config-reference#servicesllmopenrouter).

Managed-key streaming and background admission require `Content-Type: application/json`, `x-or3-cloud-intent: mutation`, and an exact same-origin `Origin` or `Referer`, or an explicitly configured browser origin. Separately authenticated bearer clients may omit origin only when they send no cookies. The browser helpers supply the required intent header. Guest foreground requests using a personal key retain their existing behavior.

## Deployment administration

Super-admin panel routes require the `or3_admin` cookie obtained from the admin login credentials. A workspace owner is not automatically a deployment admin. An account with a persisted deployment-admin grant can access workspace-scoped admin pages when it owns the active workspace; the grant does not unlock super-admin routes or settings for other workspaces.

Instance settings, Administrators, Registration, and the Plugins **Instance** tab require no Chat account or selected workspace. The Plugins **Workspace** tab targets its URL-selected workspace; switching Chat workspaces does not retarget it. Removing a workspace member removes that membership, not their account or membership elsewhere.

A workspace administrator can assign a role to an enrolled account. Use a team invitation when the recipient still needs to register.

Admin APIs resolve `WorkspaceAccessStore`, `WorkspaceSettingsStore`, and `AdminUserStore` from the selected sync backend. SQLite and Convex implement the shared bridge. For providers that declare deployment-admin grant support without a dedicated checker, the host checks the canonical user's grant in that provider's admin store and rechecks it on cached sessions. A dedicated checker, such as Convex's, is rechecked on cached sessions that hold a grant. A checker should throw when it cannot read the grant, so the request gets a retryable `503`. Convex's checker currently reports a failed lookup as no grant, which can hide an administrator's access for up to 60 seconds. SQLite supports grants on its local, Bun, and Turso runtimes; D1 does not. Unsupported providers fail explicitly rather than borrowing another backend's admin data.

For Clerk + Convex, a super admin can grant the linked Clerk account dashboard access through the signed enrollment bridge. The bridge requires matching `OR3_ADMIN_JWT_SECRET` values in Nuxt and Convex. Inspect and revoke persistent grants at `/admin/admin-users`.

Admin host restrictions cover both the panel and `/api/admin/*`, including login. Login reads at most 8 KiB of JSON, reserves one of five attempts per IP and username before password verification, and applies an additional twenty-request per-minute IP budget. New admin passwords must fit within 72 UTF-8 bytes. Changing the password (`POST /api/admin/auth/change-password`) needs a same-origin `application/json` request with `x-or3-admin-intent: admin`, so another subdomain of the same site cannot use the admin's cookie. Five wrong current passwords per account lock further attempts for 15 minutes; this budget is separate from login. A successful change revokes previously issued admin tokens and renews the requesting session.

Admin logout clears the super-admin cookie. It does not sign out the application auth provider or revoke persisted deployment-admin grants. Account logout is a separate operation; local workspace data remains in Dexie.

## Custom auth provider contract

This is an advanced source integration, not a complete new-provider tutorial. The actual contract in `server/auth/types.ts` is:

```ts
import type { H3Event } from 'h3';

interface ProviderSession {
    provider: string;
    user: { id: string; email?: string; displayName?: string };
    expiresAt: Date;
    claims?: Record<string, unknown>;
}
interface AuthProvider {
    name: string;
    getSession(event: H3Event): Promise<ProviderSession | null>;
}
```

Validate the provider's token/cookie and its expiry before returning a normalized identity; return null for unauthenticated requests. Do not accept a user ID supplied by the request as proof of identity.

A Nitro server plugin registers a factory with `registerAuthProvider({ id, create: () => provider })`, and a thin Nuxt module adds that server plugin. Keep server SDKs under `runtime/server/**`, install the module, and register the required workspace store. Client UI, session-change signaling, recovery, and any direct-provider token broker also need adapters. Copy a first-party provider's structure and verify the whole sign-in/workspace/logout journey before calling a custom stack supported.

## Diagnose an access denial

1. Confirm the SSR server and selected provider are running.
2. Inspect the GET session envelope for authentication, internal user ID, workspace ID, and role.
3. Check the operation in the [capability matrix](/documentation/cloud/capability-matrix).
4. For plugin surfaces, inspect their [access policy](/documentation/cloud/plugin-access-gating), enabled-plugin setting, and entitlement resolver.
5. For the admin panel, verify the separate super-admin session.

Use [Troubleshooting](/documentation/cloud/troubleshooting) for session, provisioning, and workspace-scope symptoms.

## Managing a workspace in Admin

On mobile, use **Dashboard → Workspaces → Manage Workspaces** to create or
switch workspaces and change settings you have permission to manage. The
sidebar’s **More** sheet is for workspace shortcuts and account options, not
deployment administration.

In the deployment **Admin** panel, use **Workspaces** to search by name, open workspace details, or choose
**Include deleted** to find workspaces that can be restored. **Create Workspace**
requires a name and an existing owner account; owner search also works with Enter
and explains when no accounts match.

Site administrators can [set a default workspace template](/documentation/cloud/workspace-templates#default-template-for-new-workspaces) under **Admin → Workspaces**. It applies to newly created workspaces, including personal workspaces at signup. A shared template selected during signup takes priority.

Workspace details distinguish member access from guest access. Viewers can read,
editors can make changes, and owners manage the workspace and its members. The
last owner's role and removal controls are disabled until another owner is added.
Guest access applies to items shared with guests, rather than making the entire
workspace public. Deleted workspaces must be restored before changing members or
creating team invitations.

**Team invitations** join the workspace named on the page. Enter a recipient's
email, choose a role and expiry (1, 3, 7, or 30 days), then create the invitation.
OR3 does not send the email: copy the link and send it to the recipient yourself.
The invitation only works with that email. Copy the link before leaving the page;
history does not return the original secret link. Cancelling an invitation stops
its link from working. **Registration → Invitations** creates accounts with their
own private workspaces instead.

### Coordinated Basic Auth source changes

Browser team invitations require the host and a workspace store that supports atomic team enrollment with a private default. Upgrade the SQLite provider alongside the host, or upgrade the Convex provider and deploy its matching workspace template. On a mixed-version installation the host reports the missing capability before it provisions the OR3 user.

The qualified Basic Auth package reads the host shared session and emits `or3:auth-session-changed` so the host owns refresh and account-change reloads. It clears the pending invitation cookie on sign-out, labels invite-only codes as required, and gives specific password and invitation recovery messages. The host pins the published provider and its lockfiles together. Initial account bootstrap completes before the server accepts requests, and an existing account is preserved on restart.
