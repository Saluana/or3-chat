# Tasks

## 1. Template creator and sharing

- [x] **1.1** Define the publisher's allowlisted snapshot, site and owner permissions, unique slugs and publication status. Done when a community owner can only publish from their own workspace and official names remain available. **R1**
- [x] **1.2** Add **Share as template** to the workspace dashboard. Done when owners can select plugins, tools, connector presets, appearance and prompts. Verify official-slug permission in the same flow and admin moderation. **R1**
- [x] **1.3** Add the landing page editor with cover upload, public byline, headline, optional introduction and editable featured items. Done when owners can preview phone and desktop layouts, publish and unpublish, and copy the referral link. **R1, R4**

## 2. Onboarding and attribution

- [x] **2.1** Render the public page with the editor’s preview component and carry the slug through the configured sign-in provider. Done when the featured descriptions match published selections, both auth paths preserve the template and unavailable links explain the fallback. **R1, R2**
- [x] **2.2** Bind a new signup to its frozen snapshot and community creator. Done when the first personal workspace receives the assignment and only one referral is recorded for the account. **R2, R4**
- [x] **2.3** Add existing-account confirmation and use the existing workspace create and switch flow. Done when confirm opens one new copy, cancel preserves the current workspace, and a repeated submission returns the same copy. **R2**
- [x] **2.4** Apply approved plugin and tool selections, eligible connector presets, the selected theme and native prompts. Verify fresh account authorization for connectors, isolation, retry safety and both palette modes. **R3**
- [x] **2.5** Add a creator-only signup count. Verify both browser journeys, private-data exclusion, retries and registration policy. Document public behavior via the docmap and provider READMEs. Keep the browser trace and screenshot. **R1–R4**

## 3. Optional paid referral rewards

- [ ] **3.1** Agree on the amount, duration, holding period, reversal policy and program budget. Expose the terms before a creator shares a rewarded link. **R4**
- [ ] **3.2** Connect a unique qualifying paid referral to a hosted-billing storage bonus. Done when the creator can see pending, awarded and reversed status, and a repeated event or renewal cannot add a second grant. **R4**
- [ ] **3.3** Qualify with test payments, refunds and disputes, and document the reward program. Verify self-referrals and existing accounts earn zero and template sharing works with billing disabled. **R4**

## Traceability Matrix

| Requirement | Component | Tasks |
| --- | --- | --- |
| R1 | Publisher | 1.1–1.3, 2.5 |
| R2 | Landing page and workspace setup | 2.1–2.3, 2.5 |
| R3 | Workspace setup | 2.4–2.5 |
| R4 | Referral attribution and hosted rewards | 1.3, 2.2, 2.5, 3.1–3.3 |

## Definition of Done

Sharing can ship once the official and community journeys pass with real workspace storage, relevant auth and provisioning checks and typechecks pass, and referral attribution is verifiable. Enable rewards separately after billing qualification and approval of the program terms.
