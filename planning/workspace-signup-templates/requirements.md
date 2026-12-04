# Requirements

## Introduction

Workspace owners and site admins publish directly from a configured workspace. Each share link opens a public landing page the publisher can personalize for their audience.

## Context

OR3 already creates a personal workspace at signup, supports creating and switching workspaces, provisions approved plugins, and stores saved themes and editable prompts. The first release targets Basic Auth and SQLite. The optional hosted billing module tracks payments and supports account storage bonuses. Hosted AI currently uses the customer's provider key.

## Assumptions

- Official links use `or3.chat/s/landscaping`. Community links use a generated suffix such as `or3.chat/s/landscaping-k7m2`, so official names stay available.
- Only an owner may publish a community template. The initial reward proposal is a fixed storage bonus for a qualifying paid referral. Its size and duration are business decisions before launch.
- An account can have one referring creator, recorded at signup. Existing users can use any template and create additional workspaces.
- Customers supply their own connections for tools that need them. Templates work on deployments with billing disabled.

## Out of Scope

Cash payouts, an AI token wallet, a public template directory, and auth providers beyond Basic Auth in the first release.

## Requirements

### R1. Create and publish

- R1.AC1 — WHEN a site admin publishes from a workspace they manage, THEN the same editor offers an official short link. Site administration manages official slugs, approved theme packages and moderation.
- R1.AC2 — WHEN an owner chooses **Share as template** in their workspace, THEN they can name, preview, publish and unpublish their community link. Site admins can disable a link.
- R1.AC3 — WHEN reviewing a template, THEN owners can select plugins, tools, eligible connector presets, appearance and individual system prompts. The publisher can review the full selected prompt text. Credentials, private connector endpoints, account permissions and workspace content stay private.

- R1.AC4 — WHEN composing the public page, THEN the publisher can upload a public cover, set the title, public byline, one-line benefit and optional short introduction, and choose which included capabilities to feature first. Each featured item starts with an editable plain-language description.
- R1.AC5 — WHEN the publisher previews the page, THEN they see the visitor layout at phone and desktop widths. Publishing updates the setup and its landing page together at the same link.

### R2. Open the right workspace

- R2.AC1 — WHEN a signed-out visitor opens a link, THEN they can sign up or sign in and retain that template choice. Successful new signup automatically opens their configured first personal workspace.
- R2.AC2 — WHEN an existing account opens the link or signs in through it, THEN it sees **Create a new Landscaping workspace?** Confirmation creates and opens a separate workspace. Cancel preserves the current one. Refreshing or double-clicking a single confirmation creates at most one copy.
- R2.AC3 — WHEN a link is unavailable, THEN the visitor sees an explanation. Normal registration restrictions and team invitations retain their existing behavior.

### R3. Deliver an independent copy

- R3.AC1 — WHEN setup completes, THEN selected approved plugins and tools are available, the workspace uses its approved base theme and supported appearance settings, and selected system prompts are editable. Credentialed connectors prompt each recipient to connect their own account.
- R3.AC2 — WHEN setup resumes, THEN it preserves edits and deletions. Republishing changes future copies only. A plugin losing approval produces a repair detail and the rest of the workspace remains usable.

### R4. Attribute referrals and optionally reward them

- R4.AC1 — WHEN a new account signs up through a community link, THEN the server records one referring creator for that account. A click, existing account or additional workspace cannot generate a paid referral.
- R4.AC2 — WHEN hosted rewards are enabled and the referred account's first nonzero subscription payment qualifies, THEN its creator receives one fixed bonus. Self-referrals, duplicate billing events and renewals earn zero additional bonuses.
- R4.AC3 — WHEN a qualifying payment is refunded or disputed, THEN its reward is held or reversed under the published program terms. A creator sees their own signup count, qualifying referrals and reward status without customer identities.
