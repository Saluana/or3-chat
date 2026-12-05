# Design

## Overview

Use the existing workspace dashboard for all publishing. Give the public page its own cover, copy and included capabilities. Deliver sharing and signup attribution first, followed by optional hosted rewards.

## Architecture

```mermaid
flowchart LR
    Admin[Site-approved themes and official slugs] --> Owner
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

- **Publisher (R1).** Add **Share as template** to the existing workspace controls. Use native dashboard typography and components. First review the setup from the current workspace. Group selectable plugins, tools, eligible connector presets, appearance and prompts, showing dependent tools under their plugin to avoid duplicate choices. Then edit the public page. Preview the full text of selected prompts before publishing. Resolve publisher identity, owner permissions, official slug rights, release eligibility and connector identities on the server. Keep admin controls for advanced theme availability, official links and moderation.
- **Public page editor (R1).** Start with the workspace name and included items. Let the creator upload an optional dedicated cover image, set a public byline, write a benefit headline and optional introduction, and reorder featured capabilities. Show useful default descriptions from public catalog metadata when available. Owners can rewrite them in their own words. Keep setup disclosures such as “Connect your own calendar” separate from editable copy. Validate image type and size and serve a dedicated public rendition. Use an approved theme color when there is no cover.
- **Landing page (R2).** Use the [mobile concept](mockups/workspace-first/03-public-link.png) as the public-page reference. Render the same page in preview and at `/s/:slug`. Lead with the cover, title, byline and headline. Follow with benefit-led entries drawn only from included items, with remaining items in an expandable list when needed. Provide one primary **Use this workspace** action and a secondary sign-in link. Preserve the selected template through auth. New accounts open their first configured workspace. Existing users confirm creation of a separate one. Recheck publication on submission.
- **Workspace setup (R2, R3).** Use the existing first-workspace, create-workspace and switch-workspace paths. Bind each request to one target and resume interrupted setup against it. Verify plugin and tool dependencies, apply the approved base theme plus portable appearance overrides, and create native prompts once. Copy eligible public connector preset identities. Each recipient authorizes their own connections and actions.
- **Referral attribution (R4).** On successful new registration, resolve the published link server-side and record its creator alongside the template assignment. Signing in only resumes the template flow. Reopening a link, changing a template, or clicking another creator's link later cannot change the referring creator.
- **Hosted rewards (R4, phase two).** Consume verified, reconciled hosted-billing payment facts. Qualify the first nonzero subscription payment once per referred account after the operator's published holding period. Start with one account storage bonus per qualifying referral, using the existing allowance mechanism. Track each grant independently so reversals affect only that referral. Use creator-only aggregate counts and status. Set reward amount, duration, refund rules and program budget before enabling it.

## Data Models

- **Template** holds the slug, publisher, publication status, validated setup snapshot and public page fields. Featured entries reference included item IDs. Publish the setup and page atomically. Unpublish removes public access to the page and its managed cover.
- **Template use** binds an account and use request to a frozen payload, target workspace and setup progress. New signup persists its pending assignment with account creation. Existing-account confirmation uses a per-confirmation key so a later intentional creation can produce another copy.
- **Referral** has a unique referred account, immutable creator and originating template. In the billing module, a reward references that referral, qualifying payment and bonus grant. Unique referral and payment keys prevent double awards.

## Error Handling

Reject unpublished links, unauthorized edits and official slug collisions. Offer ordinary sign-in or signup for an unavailable link. Preserve invite-only and disabled registration policies. If setup is interrupted, resume on the recorded target. Recheck plugin authority before applying. Keep billing reconciliation independent of signup or workspace creation.

## Testing Strategy

Run the browser journeys on both SQLite with filesystem storage and Convex with native storage. Check mobile and desktop preview against the published page, with and without a cover, including long descriptions and changed selections. Verify unpublished edits stay private, removing a plugin drops its featured entry, and connectors require the recipient’s own credentials. Cover normal signup, sign-in, confirm/cancel, retries, workspace isolation and unpublish. Save a trace and first-open screenshot. Qualify rewards in the hosted billing test harness.

## Design Decisions

The public slug selects a snapshot, and community template ownership identifies the referrer. No tracking pixel or separate referral code is required. Use storage as the first proposed reward because OR3 already supports account bonuses and hosted AI uses customer provider keys. Cash payouts and spendable AI tokens would each need a separate implementation and funding model.

## Risks & Mitigations

- Allow only explicitly public landing assets, metadata and reviewed capability descriptions. Test that private workspace file references, connector credentials and unselected prompt text never appear in the public response.
- Scope appearance to the target workspace and load it again on workspace switch. Check both workspaces in one browser.
- Bind signup intent to the registration that created the account. Recheck the active account on existing-user confirmation.
- Verify publisher ownership, new-account attribution and paid eligibility on the server. Keep reward amounts under operator control. Hold suspicious or disputed grants for review.
