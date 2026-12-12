# Official plugin candidates for OR3 Pro

**Local development evidence only · 2026-12-12 UTC.** No approved public release is established here. Treat all three as untested for production. The [official source inventory](../official-plugins/README.md) and copyright notices identify OR3 project candidates by @Saluana. For each, the publisher identity at publication, release ID and timestamp, signed digest, availability, price and coverage remain unverified. No seed entries count toward launch.

## Local compatibility results

The run at 22:40:27 UTC used Chat 0.1.144 on dirty base `ed3dc7d0a171bc697277667e2bd0ce8b1bc1c5a0`, Node 24.22.1, Bun 1.3.14 and SDK 2.3.0 (`sha256-a2e69db6fc9dbebc8e9f93a6e798d7f9944e864500b20449c7c7889a813b7d01`). Chat's [V2 capabilities](../server/admin/plugins/v2-host-capabilities.ts) advertise host 0.3.0 and plugin API 2.1.0. Its [compatibility check](../shared/plugins/v2-compatibility.ts) accepted each packaged manifest with the existing ranges `^0.3.0` and `^2.0.0`. All use isolated portable workers with no other plugin dependencies.

| Candidate | Bundled client tests | Additional grants | Free manual alternative |
|---|---|---|---|
| [Document Utilities](../official-plugins/or3-document-utilities) 1.0.0 | 17 passed, including offline outline and create request | None | Copy headings and first sentences into a new document |
| [Model Compare](../official-plugins/or3-model-compare) 1.0.0 | 18 passed with simulated model responses and availability | None | Compare existing answers side by side in a document |
| [Prompt Workbench](../official-plugins/or3-prompt-workbench) 1.0.0 | 18 passed, including offline variable preview and preset save | `storage.read`, `storage.write` | Keep a template in a document and replace placeholders in a copy |

All request `documents.read`, `documents.write`, `network.http`, `settings.read` and `settings.write`. No grant changes from the base checkout. No prior public release was verified for a permission comparison. Use free public packages first where available. These checks establish no Pro-exclusive benefit.

Each unchanged LICENSE grants GPL version 3 or later. Generated manifests and package metadata now state `GPL-3.0-or-later`. Before distribution, review the complete license text, notices, corresponding source including bundled SDK code, redistribution rights and commercial offer. The short notices in these directories alone do not establish compliance.

## Exact development inputs

SHA-256 values below bind only these bytes. A missing report, changed package, source, SDK or host needs a new test. Never attach this result to another build by version alone.

### `or3.document-utilities`

- package.zip `sha256-0388e09cde6f025eadf02ce08c11cc52960ee21e39703f1ae3f633015cb5bf07`
- source.zip `sha256-938b4ac613dfccfa63b9f0310a9b8bbf52bc3bacae4a83a3069a940d035001b0`
- Package tree `sha256-cc4cd566b876c54b3b2a3b71ca886a5daa15c814428be1166bea8b74fc8fd9ec`
- Source snapshot `sha256-cbbd49e712e435f6ab0a4b86cc05b29239c69d5cd47a21b8b11025069816a256`

### `or3.model-compare`

- package.zip `sha256-e1af269798125af5ad48bdaf8732e93a4ad32edc8072446b00cdc6bfbd8baa82`
- source.zip `sha256-040351fbda3cc2144f08d47bd2202109d32c798131b88d6e40dd6da77913f08b`
- Package tree `sha256-6df601f445e02d96943aff794b7f8a5e062ef2b17667498c8fba5717a720b444`
- Source snapshot `sha256-6e0c3e2c6982538d92350024dd69a7b467728d0e5299b967e28b69ca0c5f3acf`

### `or3.prompt-workbench`

- package.zip `sha256-e54f0ce621674b4bc0658c0f771a436bea516d786e23456f9255a0a5a80be4cb`
- source.zip `sha256-44197e45f7e957cfc0914d87980c415c3837faff07d2ec3c8d83a016b23c035e`
- Package tree `sha256-9e691e46e0789c2c4f4a545db5be47290a6468945987dcb8125b9bdf6a1f95dd`
- Source snapshot `sha256-9b607ebed26f6e3221fa4c276fcad647ab48a4cfbd8b88ab7f2a92a9fb48b945`

## Reproduce offline

From the prepared Chat root, use the installed SDK matching `packages/plugin-sdk` and Node with `tsx`. Run one candidate at a time through the [verifier](../scripts/test/pro-official-candidates.mjs).

```sh
node --version
bun --version
bun --no-install scripts/test/pro-official-candidates.mjs --development
node_modules/.bin/tsc --noEmit -p packages/plugin-sdk/tsconfig.json
```

The verifier checks the SDK hash, validates the candidate receipt and archives, extracts both, checks the generated descriptors and rebuilds with frozen dependencies in disposable storage. All three rebuilt package trees matched. Tests from each source ZIP run against its bundled client. The verifier prints receipts and removes temporary files. Keep the output with the test date.

The SDK is a required build input supplied as a local peer. Bun marks it optional for automatic installation so it never needs a registry lookup. Each Bun lock records that peer declaration. The receipt pins the SDK bytes separately. A bare source ZIP needs the matching SDK supplied in a parent `node_modules` as the verifier does. The GitHub import path requires a pinned dependency or vendored archive and is outside this proof.

The ordinary Marketplace check reported `source-dirty` and `lockfile-missing` because the new locks were still untracked. The extracted development sources included all three respective locks and their only check issue was `source-dirty`. After committing all intended inputs including the locks, require a clean checkout and rerun without the development flag.

```sh
git status --short
git ls-files 'official-plugins/*/bun.lock'
bun --no-install scripts/test/pro-official-candidates.mjs
```

Require three tracked locks and no status changes. The default run also requires clean Marketplace inspection and invokes the CLI's local candidate preparation and frozen qualification. Compare both ZIP digests and both tree hashes for every candidate. Preserve the new clean receipts with the actual revision. No upload, release signature, publication or live entitlement check runs here.

## Writing desk rehearsal

The [guide](../public/_documentation/plugins/pro.md#writing-desk) requires separate owner approvals, free listings and workspace setup. The two member tests used the SDK test host with no configured models.

1. Enter `Edit for clarity: {{draft}}`, update preview, fill the exposed draft field and update again. The preview was `Edit for clarity: We will meet on Monday.` The saved Clarity preset retained the template.
2. Paste the guide's meeting sample and transform with Outline (offline). The preview contained exactly two bullets, “Meeting” and “We will meet on Monday.” Create new document became available after preview and returned the reviewed content to the host. Neither exercise submitted a completion or network request.

Still required on a signed staging installation are owner approval, member access, real browser isolation, persistent preset and document creation, and verification that the original remains unchanged. Optional AI runs may send text to providers and incur separate charges. Review models, pricing and data policy before use. No live provider, Shop, recovery or billing journey ran here. Keep new sales disabled pending release and operational evidence.
