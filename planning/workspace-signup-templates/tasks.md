# Tasks

## 1. Template creator and sharing

- [ ] **1.1** Define the publisher's allowlisted snapshot, site and owner permissions, unique slugs and publication status. Done when a community owner can only publish from their own workspace and official names remain available. **R1**
- [ ] **1.2** Add **Admin → Workspace templates** with create, edit, preview and publish. Done when an admin can copy `/s/landscaping` for an ad. **R1**
- [ ] **1.3** Reuse the editor for **Share as template**. Done when an owner can select prompts, inspect every shared field, copy the referral link and unpublish it. Verify admin disable. **R1, R4**

## 2. Onboarding and attribution

- [ ] **2.1** Add the public landing page and carry the slug through Basic Auth. Done when two tabs preserve their chosen templates across sign-in or signup and unavailable links show an explanation. **R2**
- [ ] **2.2** Bind a new signup to its frozen snapshot and community creator. Done when the first personal workspace receives the assignment and only one referral is recorded for the account. **R2, R4**
- [ ] **2.3** Add existing-account confirmation and use the existing workspace create and switch flow. Done when confirm opens one new copy, cancel preserves the current workspace, and a repeated submission returns the same copy. **R2**
- [ ] **2.4** Apply approved tools, workspace colors and native prompts on both paths. Done when retries preserve edits, revoked releases produce repair details, and a second device loads the correct workspace palette. **R3**
- [ ] **2.5** Add a creator-only signup count. Verify both browser journeys, private-data exclusion, retries and registration policy. Document public behavior via the docmap and the Basic Auth README. Keep the browser trace and screenshot. **R1–R4**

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
