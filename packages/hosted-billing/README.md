# Optional hosted billing

Operator-installed Nuxt module for a Basic Auth / local SQLite host. It is not a
workspace marketplace plugin: workspace owners must not be able to disable a
host's payment policy. It is off by default, absent from static builds, and has
its own Stripe dependency and lockfile. Ordinary OR3 installations do not need
to install that dependency.

See [Hosted billing setup](../../public/_documentation/cloud/hosted-billing.md)
for activation, Stripe configuration, storage accounting and operational limits.

The billing client sends the displayed account's internal ID in `x-or3-account-id`
on status, refresh, Checkout and portal requests. A mismatch with the authenticated
session returns HTTP 401 before trial or Stripe work. Checkout and portal also
return 401 (`Workspace session changed`) when the header is missing. Status and
refresh still accept requests without it. Reload older tabs before opening Stripe.

A declared server action from an installed Shop plugin uses the user's Shop
entitlement and the dispatcher's workspace authorization. Free and kept access
therefore covers these actions after Cloud plan expiry. Cloud storage, sync
and other hosted endpoints continue to enforce the applicable hosted access rules.

```sh
bun install --cwd packages/hosted-billing --frozen-lockfile
bun run test:hosted-billing
bun run type-check:hosted-billing
bun run test:e2e:hosted-billing
```

The browser harness uses disposable Basic Auth/SQLite/filesystem providers and
synthetic Stripe credentials; it never charges a card or calls Hippius. Its
screenshots and trace are saved under `output/hosted-billing/`. Payment lifecycle
tests use the real Stripe SDK for signature verification, with mocked remote
API responses. A real Stripe sandbox Checkout/webhook test is required before
activating live payments.

To verify the opt-in production bundle in a disposable checkout, use:

```sh
bun scripts/test/run-workspace-cloud-e2e.ts --billing --build
```

This module is source-host integration code, not a published SDK package or a
managed-release activation mechanism. Follow the repository's canonical update
guide when deploying changes.

## Mac remote access staging

The [private staging edge](../../deploy/remote-access/Caddyfile.staging) serves the workspace wildcards separately from the static site. Device sign-in requires a one-time approval in the return fragment and the verifier from the same browser tab.

Leave `NUXT_PUBLIC_REMOTE_ACCESS_ORIGIN` empty to disable the directory. For a
staging host it must match the HTTPS origin in `OR3_BILLING_BASE_URL`, without
a port or trailing slash. Use a single Node process, authenticated OR3 relay
and a trusted HTTPS edge. Preserve Host and overwrite forwarded host, protocol
and client address. Serve generated and custom subdomains only through this edge. Route
the relay and existing service names first and keep cloud cookies host-only.
Use wildcard TLS and DNS. Reserve any new service names in `claimableRemoteName`
before routing them. The directory rejects unknown names and resolves an enabled custom name to the
same permanent binding as the generated address. Pairing, passkeys, browser
sessions and guest connections stay specific to the requested origin. Older Macs
that renew without `x-or3-custom-origin: 1` retain the page redirect until updated.
The directory saves this capability with each binding so restarts keep the same
routing. Existing registrations keep forwarding until the first renewal from an
updated Mac.

For separate workspace hosting, keep the Cloud directory and billing on
`https://staging.or3.chat` and set `NUXT_PUBLIC_REMOTE_WORKSPACE_ORIGIN` to
`https://staging.or3.net` (build default `OR3_REMOTE_WORKSPACE_ORIGIN`).
The production pair is `https://or3.chat` and `https://or3.net`. Only route
the matching workspace wildcard to this service, with a certificate for
that wildcard. Leave the static site, www, mail and other explicit hosts
untouched. Keep the old workspace wildcard routed during the transition.

Macs that send both `x-or3-custom-origin: 1` and `x-or3-workspace-site: 1`
on renewal advertise the new site. Older builds retain their existing
addresses. The directory keeps the same binding and account name for both
sites. Signing in on the new address requires a separate device pairing.
For rollback, stop forwarding the workspace wildcard to the app first.
Clear the workspace setting and restart the hosted process. After renewal
the Mac advertises directory links again. Keep the host guard deployed and
verify the static apex and existing links before removing the wildcard.
Only the exact billing host serves Cloud, even with both settings cleared.

A paid account can reserve one name in Account settings, even before enrollment.
The billing database stores it in `remote_mac_addresses` against the permanent
binding slug. Claims never issue credentials. Switching to the automatic address
disables the custom origin and keeps the name reserved. Disconnects and expired
plans stop custom access. Retired links are never assigned to a different account.

The directory uses the billing database and checks for paid access or renewal
grace. Pending approvals, device sessions and relay admissions are in memory.
Disconnect invalidates the credential and retains the owner's address.
Account deletion retires the address even when the directory is disabled.
Uninterrupted renewals and grace preserve pairing without renewing the Mac’s
live connection. A lapse, pause, review hold or replacement subscription
requires the owner to approve the Mac again. Local files stay on the Mac.

Shared access also requires `OR3_REMOTE_ACCESS_SHARED_STAGING=true` at both
build and runtime. Forward WebSocket upgrades only for the official origin's
`/remote-access/control` and `/remote-access/data` paths and for the generated
subdomains' `/remote-access/guest`. Keep this off until the admission limits,
revocation, certificate handling and reconnect flows have been verified on staging.

## Offer versioning

Billing schema v4 seeds the existing annual USD $40 offer and preserves existing
trial/subscriber cohorts. Accepted historical and retired prices remain valid for
reconciliation; unknown or ambiguous matches hold for review without clearing
confirmed payment facts. New Checkout attempts use the current offer, and an
ambiguous retry keeps its original price. Current-cohort allowance changes do not
rewrite historical cohorts. Support trial extensions retain their promised
allowance as well as their deadline.

Checkout retries check the session's current Stripe state. A session that completes
during a retry cannot start a second subscription, and a recovered expired session
is replaced in the same request. Billing health records the latest reconciliation
outcome from webhooks, Checkout, customer refreshes and support; an account without
a Stripe customer does not count as reconciled.

`OR3_BILLING_STRIPE_PRICE_ID` seeds the first offer only. If it differs from the
saved current offer on startup, a warning directs the operator to manage offers
in the admin panel; changing the environment value does not change accepted terms.

The Accepted offers workflow validates an existing active annual USD price without
quantity transformations (`transform_quantity` must be unset),
previews the future-only effect, and commits a revisioned change with a reason and
atomic audit record. It does not create prices, migrate subscribers, configure tax,
or upgrade the Stripe API. The real test-mode gate is
`bun run test:e2e:hosted-billing:stripe --env <private-test-env>`; its receipt covers
old/new Checkout prices, historical invoices and unchanged trial deadlines. Live
activation still requires that gate; mocked/browser tests alone do not qualify it.

The offer editor is available after disposable Stripe API and browser
qualification. It requires explicit price validation and impact preview, a reason,
and the current offer revision. Confirmation validates the price again; retiring
an offer preserves its recognition for existing subscribers. Opening the page
remains local and never contacts Stripe. This development qualification does not
change a live price or replace release/deployment verification.

Current-cohort allowance saves require an impact preview in the form, a reason,
operation ID and settings revision. The server commits allowance/offer revisions
and the audit record atomically; an audit write failure rolls back the change.

## Account deletion

Keep the original billing database, Stripe account, API key and trial hash key available throughout deletion. The job pins a digest of the configuration. A changed binding requires restoring the original configuration or operator reconciliation before retrying. Keep the monthly, annual and historical OR3 price IDs configured. The Stripe key needs permission to list, retrieve and expire Checkout Sessions and list, retrieve and update subscriptions.

Account closure fences new checkouts and expires open OR3 sessions. It [stops renewal at period end](https://docs.stripe.com/billing/subscriptions/cancel) and verifies the subscription again. It preserves invoices and payment records and issues no automatic refunds. Unrelated products on a shared customer stay untouched. Mixed subscriptions, inconsistent ownership and unknown prices require an operator to review the customer and local billing records. Resolve those discrepancies and let the worker retry. An interrupted Checkout creation can defer verification for up to 25 hours to cover [Checkout expiry](https://docs.stripe.com/api/checkout/sessions/create). Keep webhook processing active for late events.
