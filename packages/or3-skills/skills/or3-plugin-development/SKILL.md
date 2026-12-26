---
name: or3-plugin-development
description: Build, debug, validate, and package OR3 Chat plugins or source contributions such as panes, commands, tools, editor extensions, and integrations.
license: GPL-3.0
compatibility: Local browser development requires an OR3 Chat checkout and Bun. Installable packages use the current @or3/plugin-sdk contract.
metadata:
  author: OR3
  version: 0.1.0
  or3-product: or3-chat
  or3-plugin-api: "1,2"
---

# OR3 plugin development

Use existing registries or public SDK contracts for the requested behavior.
Consult the checkout's plugin overview, SDK support table, and defining types through [repository navigation](../../shared/repository-navigation.md).

## Runtime choice

Start with how people should install and remove the feature. When the user asks for a plugin, default to an independently installable package. Check the host support table, grants and actual loader before choosing a runtime.

| Path | When to choose it | Example |
| --- | --- | --- |
| Portable (`isolated-client`) | First choice for a Marketplace package when a worker and mediated APIs cover the task. Supports host-rendered UI, isolated panes, storage, approved model calls and namespaced client tools. | A CSV converter or prompt workbench |
| Reviewed `trusted-host` | Choose when the package needs a supported host-only capability such as Vue UI, editor extensions, a declared server route or a host-managed paid tool. Trusted code runs in the host realm. Confirm that the target accepts this trust level. | A chat editor or OpenRouter generation tool |
| Source contribution | For an explicitly bundled customization maintained and rebuilt with Chat. It may use app aliases, composables and Nuxt imports. A Nuxt entry alone cannot be uploaded as a Marketplace package. | Site-specific startup behavior |
| Admin plugin | For global administrator pages and dashboard widgets. Use the separate admin extension API and build-time discovery. | An operator dashboard |

Do not target `isolated-server` on this host. A server-only package cannot enter trusted Marketplace review. If the requested behavior exceeds the available SDK, identify the missing contract and add the narrowest supported host capability. Never silently change the trust level.

For a standalone package, keep the manifest, client entry, tests, license, notices and frozen lockfile with the package. Use public `@or3/plugin-sdk` contracts without private app aliases or Nuxt auto-imports. A trusted client can request a supported operation through `context.contributions.register`. Confirm that both the browser canary and the live runtime implement it. For paid or durable work, verify server admission, credential ownership, cancellation and recovery independently.

Test install, workspace enablement, disable, re-enable and removal. For related packages, run each alone and both together. Verify a disabled package cannot charge the user, registrations disappear, and shared tools survive until the last owner leaves. Use the marketplace submission skill for authorized uploads. Distinguish private drafts, review, approval and publication.

## Prepare a Marketplace build

- Confirm the target origin and publisher namespace before generating archives. Keep the manifest ID and version identical across source, built entry, and listing. Freeze again after any edit, including a screenshot or icon.
- For portable packages, qualify the candidate with its policy, setup descriptor, source and receipt. For trusted host, use the SDK build and pack commands and a ZIP of the exact buildable source. Put the manifest at each archive root. Omit credentials, local state, dependency directories and cached build output from source.
- Rebuild from a clean source extraction with the pinned SDK and Bun. Compare the **package tree digest** to the uploaded package. The automatic trusted runner uses an offline SDK build without installing publisher dependencies or running lifecycle scripts. If your build relies on either, document the dependency and coordinate validation before submission.
- Test the sealed entry in Chat. Check feature negotiation, registration, cleanup and any declared routes. The Marketplace Chromium canary exercises setup with limited host services. It does not verify live provider calls, billing or persistence.

After browser confirmation the Marketplace schedules validation automatically. Check the original submission on the same origin. Follow the submission skill for status handling.

## Boundaries

- Use stable IDs that satisfy the target registry's schema and retain owned cleanup for registrations and resources.
- Keep tool execution runtimes, server/client imports, originating workspace identity, and optional UI loading explicit.
- Request only necessary grants and network destinations; isolation must fail closed rather than silently use trusted execution.
- Version persisted settings and honor state compatibility; disable, uninstall, data deletion, and pointer rollback are distinct operations.
- Inspect actual SDK/types/examples rather than copying an API from an older skill.

Validate package imports and manifest/grants, then use the current CLI's `validate`, `test`, `build`, `pack`, and `inspect` operations.
For source edits, run affected canonical tests and type checks.
Successful packaging does not establish installation, browser activation, or promotion.

If the public surface cannot express the feature, route the missing capability to `or3-core-development` with the relevant evidence.
See [quality gates](../../shared/quality-gates.md), [permissions and trust](../../shared/permissions-and-trust.md), and [completion guidance](../../shared/completion-contract.md).

Checkout references: `public/_documentation/plugins/overview.md`, `first-plugin.md`, `plugin-sdk.md`, `manifest.md`, and `runtime-and-security.md` in that category.
