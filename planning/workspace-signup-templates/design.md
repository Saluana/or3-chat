# Design

## Overview

Use one template format, two publishing surfaces and one short-link route. Deliver sharing and signup attribution first. Add optional rewards behind hosted billing as a second release.

## Architecture

```mermaid
flowchart LR
    Admin[Admin template creator] --> T[Published template]
    Owner[Share as template] --> T
    T --> Link["/s/slug"]
    Link --> New[New signup]
    Link --> Existing[Existing account]
    New --> First[Prepare first workspace]
    Existing --> Confirm[Confirm new workspace]
    Confirm --> Copy[Create and open copy]
    New --> Referral[Record community referral]
    Referral --> Reward[Qualifying paid referral bonus]
```

## Components and Interfaces

- **Publisher (R1).** Put the official creator in the admin dashboard. In workspace settings expose **Share as template** to owners. Reuse the same editor and preview. Store ownership and official status from the server session. Reserve unsuffixed slugs for admins. Authorize the source workspace, validate selected plugin releases against site policy and allow only registered palette colors and explicitly selected plain-text prompts. Start with zero selected prompts. Share exactly the reviewed snapshot. Disable and unpublish stop future uses.
- **Landing page (R2).** A GET on `/s/:slug` displays the template title and included tools. Carry the slug through the normal signup or sign-in flow in that tab. After a successful new registration, configure the first owned workspace automatically. An existing session or successful sign-in displays **Create workspace** and **Cancel**. Recheck publication on submission. A public link never grants membership in the source workspace.
- **Workspace setup (R2, R3).** Reuse the personal workspace created through `server/auth/session.ts` for new accounts. On existing-account confirmation, extend the existing create flow in `server/api/workspaces/index.post.ts` and switch through `server/api/workspaces/active.post.ts`. Persist a unique request ID and target atomically with workspace creation so a retry returns the same workspace. Both paths use `server/workspaces/provisioning.ts`, normal plugin approval and repair handling, a workspace-scoped Blank palette, and create-only prompt posts with stable IDs. Recover incomplete setup even if the target workspace already exists.
- **Referral attribution (R4).** On successful new registration, resolve the published link server-side and record its creator alongside the template assignment. Signing in only resumes the template flow. Reopening a link, changing a template, or clicking another creator's link later cannot change the referring creator.
- **Hosted rewards (R4, phase two).** Consume verified, reconciled hosted-billing payment facts. Qualify the first nonzero subscription payment once per referred account after the operator's published holding period. Start with one account storage bonus per qualifying referral, using the existing allowance mechanism. Track each grant independently so reversals affect only that referral. Use creator-only aggregate counts and status. Set reward amount, duration, refund rules and program budget before enabling it.

## Data Models

- **Template** holds a unique slug, publishing owner, official or community designation, publication status, title and allowlisted snapshot. Publishing replaces the snapshot for subsequent uses.
- **Template use** binds an account and use request to a frozen payload, target workspace and setup progress. New signup persists its pending assignment with account creation. Existing-account confirmation uses a per-confirmation key so a later intentional creation can produce another copy.
- **Referral** has a unique referred account, immutable creator and originating template. In the billing module, a reward references that referral, qualifying payment and bonus grant. Unique referral and payment keys prevent double awards.

## Error Handling

Reject unpublished links, unauthorized edits and official slug collisions. Offer ordinary sign-in or signup for an unavailable link. Preserve invite-only and disabled registration policies. If setup is interrupted, resume on the recorded target. Recheck plugin authority before applying. Keep billing reconciliation independent of signup or workspace creation.

## Testing Strategy

Use the existing Basic Auth + SQLite Playwright setup. Publish one official and one community template from a workspace containing private fixtures. Inspect the public response and created copies for leakage. Exercise new signup, sign-in, already-signed-in confirm and cancel, two tabs, duplicate submissions, unpublishing, workspace switching and interrupted setup. Verify tools open, both palette modes apply and independent prompts remain editable. Save a trace and a first-open screenshot. For rewards, use hosted billing's test-mode harness for first payment, duplicate delivery, renewal, refunds and disputes. Verify one bonus and the resulting account allowance.

## Design Decisions

The public slug selects a snapshot, and community template ownership identifies the referrer. No tracking pixel or separate referral code is required. Use storage as the first proposed reward because OR3 already supports account bonuses and hosted AI uses customer provider keys. Cash payouts and spendable AI tokens would each need a separate implementation and funding model.

## Risks & Mitigations

- Prevent accidental disclosure through a field allowlist and a preview of the exact shared text. Exclude theme backgrounds that reference workspace files.
- Scope appearance to the target workspace and load it again on workspace switch. Check both workspaces in one browser.
- Bind signup intent to the registration that created the account. Recheck the active account on existing-user confirmation.
- Verify publisher ownership, new-account attribution and paid eligibility on the server. Keep reward amounts under operator control. Hold suspicious or disputed grants for review.
