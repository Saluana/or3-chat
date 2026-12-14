# Set up Cloud

Use the managed `@or3/cloud` distribution for normal local or single-VPS deployments. It runs a versioned container with Basic Auth, SQLite sync, and filesystem storage. The canonical host installation guide, including firewall, Caddy, Cloudflare, and Tailscale details, is [Installation and operations](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/installation.md).

## Before you start

Install Docker Engine and Docker Compose v2. The operator CLI requires Node.js 24.22.1 or later in the 24.x line to run through `npx`; the container owns the application dependencies. Supported container architectures are Linux amd64 and arm64, including those architectures through Docker on a local machine.

`init` creates an `or3-cloud` folder for the deployment; run later operator commands from inside it. Do not install application dependencies or build OR3 source in that folder.

## Run locally

```bash
npx @or3/cloud init --local
```

The installer asks for your email and creates separate passwords for the owner’s app account and the `/admin` dashboard. The owner-only `or3-cloud/.or3-initial-credentials` file labels them `OR3_BASIC_AUTH_BOOTSTRAP_PASSWORD` and `OR3_ADMIN_PASSWORD`. Save both in your password manager, then delete the handoff file. Open [the local app](http://127.0.0.1:3000) using the owner password. If the port is occupied, use `--port 3100` at initialization.

Local mode binds to loopback and does not install Caddy. Keep it local unless you deliberately configure a supported exposure path.

## Run on a public domain

Use a Linux VPS with at least two CPU cores, 4 GB RAM, and 20 GB disk. Point your domain's DNS at the VPS and allow host ports 22, 80, and 443 through your existing firewall. The installer does not change firewall rules; follow the canonical installation guide before applying host-specific rules.

```bash
npx @or3/cloud init --public --domain cloud.example.com
```

Caddy handles HTTPS and proxies over the private Compose network. Do not expose OR3 port 3000 publicly. Sign in at your domain using the saved initial credentials. With Cloudflare, first obtain the origin certificate using DNS-only mode; any later proxy must use Full (strict).

## Separate credentials on an older install

Older installers gave the owner and the super-admin the same initial password. An update preserves existing credentials. If both logins still share a password, or you are unsure, run the managed `credentials reset --yes` command from the deployment directory with the exact installed `@or3/cloud` version. Set two distinct passwords when prompted. The reset restarts OR3 and signs out app users and administrators. Verify normal app sign-in and `/admin` sign-in separately afterward. [Credential reset and recovery steps](/documentation/cloud/deployment-operations#credential-reset)

## First login and invitations

Managed registration is invite-only. The bootstrap account is the initial owner. Use **Admin → Registration → Invitations** to give a new user their own private workspace. Use **Workspaces → a workspace → Team invites** when you intend to share that workspace. Signup invites need provider support from the updated Basic Auth and SQLite packages. Older deployments retain team invites until updated through the [Cloud update guide](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/cloud-updates.md).

For both invite types, a super admin can [enable Cloudflare invite email](/documentation/plugins/install-and-manage#invite-email). To use your own provider, register a server plugin for [invite email delivery](/documentation/hooks/reference#invite-email-delivery).

Connect an OpenRouter account or paste an OpenRouter key to send AI messages. Cloud account credentials do not provide model access. See [accounts and access](/documentation/cloud/auth-system) for the distinction.

The managed image includes bundled plugins and themes. Custom trusted source upload/install controls are hidden because the immutable image cannot rebuild them. Use the editable source path for extensions you maintain.

Operator JSON-enabled releases create `or3.config.json` and its editor schema in the deployment directory. Use the file to change upload limits, model defaults and backup retention. See the [configuration reference](/documentation/cloud/config-reference).

## Verify the deployment

From the deployment directory:

```bash
npx @or3/cloud doctor
npx @or3/cloud status
```

Then use two browser profiles or devices signed into the same account and workspace:

1. In the first browser, create a conversation and send a short message. In the second, confirm that conversation and message appear.
2. Upload a small allowed file in the first browser. Open or download it in the second, confirming both metadata and file contents are available.
3. Temporarily disconnect the first browser, make a local change, reconnect, and confirm the change reaches the second browser without duplication.
4. If you have multiple workspaces, switch and confirm data stays in the correct workspace in both browsers.

Retain the doctor result, the test conversation ID, and the small test file so you can repeat this check after an update or recovery. Do not clear browser storage to fix sync while unsent changes remain.

## Back up before depending on it

Create a backup and list it:

```bash
npx @or3/cloud backup
npx @or3/cloud backup list
```

Backups contain protected credentials and private data. Store an encrypted off-host copy and keep the deployment's `.or3-cloud/backup-auth.key` separately in an encrypted secret store; the archive alone cannot authenticate a restore on a recovered host. Follow [operations](/documentation/cloud/deployment-operations) for export, restore confirmation, and recovery verification.

Use [Updating OR3](https://github.com/Saluana/or3-chat/blob/or3-cloud/docs/cloud-updates.md) for updates. Provider replacement is not a data migration: changing a provider ID does not copy accounts, memberships, conversations, or files.

## Editable source

Contributors start the checkout with `bun run dev`. It reads `.env`, so it runs the local-first app until the source wizard turns on SSR auth, and the configured SSR application after that. For a custom Cloud stack, use the [source wizard](/documentation/cloud/or3-cloud-wizard), then read [Choose and wire providers](/documentation/cloud/providers) and [configuration](/documentation/cloud/configure). The source wizard and the managed operator have different responsibilities.

`bun run dev` uses the existing provider configuration; configure it through the
source wizard first. It does not generate credentials or select a provider
stack. `dev:offline` disables Cloud features for browser-only development.

The source launcher uses Node by default and selects Bun when an active SQLite
provider uses `OR3_SQLITE_DRIVER=bun` (or `bun:sqlite`). This includes the auth
workspace store when sync transfer is disabled. It checks Bun's built-in SQLite
and any required `better-sqlite3` bindings in the selected runtime before Nuxt
starts. Install the project-pinned Bun version for Bun configurations. Basic
Auth still needs its own `better-sqlite3` binding with either sync driver.

## File organization

The updated host enables folders automatically in Files and Project Home. SQLite and Convex sync the layout as ordinary workspace metadata.
