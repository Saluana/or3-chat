# Publish your plugin

For a short walkthrough, start with
[Submit your first plugin or app](/documentation/plugins/first-submission).
Portable apps and plugins follow the same marketplace review process.
Trusted-host authors have a separate packaging path in step 2.

**Marketplace drafts are private. After publication, anyone can download
the approved source archive**, even if your repository is private. Public
GitHub Actions readers can access build artifacts earlier. Inspect the files
before uploading or running a workflow.

Create a marketplace developer profile before uploading. A developer with
the namespace `my-tools` can use an ID such as `my-tools.greeting`. If your
existing ID belongs outside your namespace, ask the operator about assigning
that exact ID before you rename anything. You can prepare a draft while
waiting for review access. Sending it for review requires an active, enabled
profile and recent account verification.

## Choose how to start

- **Terminal.** From a portable project, run `or3-marketplace check .` for
  local checks, then `or3-marketplace apply .`. The CLI guides you through
  browser login, file review, upload and missing listing details. You can
  press Enter to finish the listing in the browser.
- **GitHub.** Run `or3-marketplace link .` or choose **Import from GitHub**
  in the developer workspace where enabled. See [GitHub updates](#github-updates).
- **Browser.** Use **Developers → Submissions** to select your package,
  source and portable receipt directly.

The CLI requires Git, Node.js 22 or newer and Bun 1.3.14 or newer. When your
Marketplace offers a CLI download, install from the provided URL. For example,
on staging **once the download is available**, run

```sh
npm install -g --ignore-scripts https://staging.marketplace.or3.chat/downloads/or3-marketplace.tgz
```

The CLI is not published to the public npm registry. From an OR3 Chat checkout
with dependencies installed, you can also use
`bun run marketplace:submit -- check /absolute/path/to/plugin`. Replace the
command name in the following examples with `bun run marketplace:submit --`
and use absolute paths when working from that checkout.

Site downloads default to their own Marketplace. A source checkout uses
staging and a manual `npm pack` uses production. Check `or3-marketplace --help`
to see your default. To override it, add `--origin https://marketplace.or3.chat`
to each command, including login. Confirm your account and destination before
uploading. Each environment has separate drafts and credentials.

## 1. Prepare a clean source revision

Before building, check the package contents.

- Declare your chosen SPDX license expression in the [manifest](/documentation/plugins/manifest)
  and include the full terms in `LICENSE` at the package root.
- Add `THIRD_PARTY_NOTICES` at the package root with notices for bundled
  dependencies. If there are none, state that explicitly in the file.
  Portable builds bundle `@or3/plugin-sdk`, which is MIT licensed, so include
  the text of its `LICENSE` there. The SDK's license doesn't limit which license
  you choose for your plugin.
- In the portable starter, edit `baseManifest` in `.authoring/profile.config.mjs`
  and run `bun run profile:generate` after changing the license, ID or version.
  Keep the manifest exported by `client.mjs` in sync. Include the generated
  `or3.package-policy.json` and `or3.setup.json`.
- Include any screenshots you want in the listing before freezing the package.

Run these checks from the portable plugin directory.

```sh
bun run profile:check
./node_modules/.bin/or3-plugin validate .
./node_modules/.bin/or3-plugin test .
```

For a trusted-host package without profile generation, omit `profile:check`.
Run your project's typecheck and behavior checks too. Commit source, tests,
generated descriptors and the lockfile. Exclude installed dependencies, build
output, local host profiles and credentials. If a published version's files
change, choose an unused version.

## 2. Prepare the files for your package type

### Portable app or plugin

Choose a new output directory outside the package source. A plain
`or3-marketplace check .` inspects local inputs without authentication or
upload. To build, qualify and see both exact archive inventories, run

```sh
or3-marketplace check . --prepare --out ../candidates/greeting-1
```

Alternatively, create the same three files using the SDK in a new directory.

```sh
./node_modules/.bin/or3-plugin candidate . --out ../candidates/greeting-1
./node_modules/.bin/or3-plugin candidate --verify ../candidates/greeting-1
./node_modules/.bin/or3-plugin candidate --qualify . --candidate ../candidates/greeting-1
```

| File | Purpose |
| --- | --- |
| `package.zip` | The deterministic built package that will run |
| `source.zip` | The source snapshot used to reproduce it |
| `receipt.json` | Package, source, authority, revision, SDK, lockfile, and runtime identities |

`--verify` checks the frozen files without rebuilding. `--qualify` rebuilds
from the frozen source with matching clean revision and dependency inputs and
requires byte-equal output. A dirty candidate can be tested locally, but cannot
qualify for publication. After a source change, create a new candidate directory.
Keep the tested archives unchanged.

### Trusted-host package

For `trust: trusted-host` with `runtime.client.isolation: host`, run the SDK
[`build` and `pack` commands](/documentation/plugins/plugin-sdk-cli) and create
a separate ZIP of the exact buildable source, including the lockfile.
The CLI reports the source as unverified because a clean checkout cannot
prove which files were put in an external archive. Server-only plugins are
unsupported. Check
that a clean extraction reproduces the package tree and test it in a
compatible host. Inspect both archives below, then skip the portable
candidate test and use the trusted-host command in step 4.

### Inspect both archives

Use an archive viewer or `unzip -Z1` on **each** ZIP. Check for unexpected
files, including ignored local files, credentials, private notes and unrelated
projects. Confirm the package contains its manifest, license and notices.
Remove any unintended inputs and rebuild before uploading. Each archive
can be at most 32 MiB. A portable source ZIP must also fit within 32 MiB
when expanded.

## 3. Exercise the portable candidate in OR3

The watched development loop checks disposable candidates as you edit. For
release verification, test the explicit frozen candidate too. From the OR3
Chat source checkout, run

```sh
bun run dev:plugin
```

Open the printed loopback URL and sign in as the local owner. The manual host
must meet the [development admission requirements](/documentation/plugins/runtime-and-security#local-development-admission).
Open **Admin → Plugins → Development candidate** and follow these steps.

1. Select the candidate's `package.zip`, `source.zip`, and `receipt.json`.
2. Review requested access, admit it, run the candidate check, and promote it.
3. Enable it in the test workspace, open it, and exercise its useful action.
4. Verify required setup, saved data, disable/re-enable, and any relevant
   workspace switching. Model calls incur the displayed provider costs.
5. Optionally export the developer verification receipt and retain your
   screenshots or other repeatable interaction evidence with the candidate.

The optional verification receipt identifies what you tested. The marketplace
independently validates the files and reviews the submission before signing.

## 4. Create a marketplace draft

Interactive `apply` can sign you in. To check the account first, run

```sh
or3-marketplace login
or3-marketplace whoami
```

Approve the browser request using your intended Marketplace account. On a
remote terminal, use `or3-marketplace login --device` and verify the matching
code yourself. The CLI prefers the OS credential store. If unavailable,
`login --credential-store file` explicitly uses private local configuration.
Keep credentials out of your project, agent prompts and logs. Disconnect a
lost terminal from Marketplace **Account**.

A listing file is optional. To prepare one in advance, save the following
as `listing.json` outside the package. Replace both
example links with your public HTTPS pages. The support page should explain
how to get help. The privacy page should cover data use and removal, even
if you collect no data. A public README section is fine.

Choose one category and up to three optional tags. `productivity` is a tag.
For `network.http` or `ai.invoke`, include `externalCostNote` and describe
the required services and who pays. Keep the sample cost statement only
if it is accurate.

<!-- marketplace-listing-example -->

```json
{
    "category": "utilities",
    "tags": ["productivity"],
    "supportUrl": "https://example.com/support",
    "privacyUrl": "https://example.com/privacy",
    "externalCostNote": "No external charges are required."
}
```

From the matching clean **portable** checkout, upload the tested candidate.

```sh
or3-marketplace apply . --candidate ../candidates/greeting-1 --listing ../listing.json
```

For a **trusted-host** package, inspect both archives before confirming.

```sh
or3-marketplace check . --trusted-package ../package.zip --source-archive ../source.zip
or3-marketplace apply . --trusted-package ../package.zip --source-archive ../source.zip
```

Review the destination and both file lists. The CLI asks before sending any
files. After upload it attaches the portable receipt where applicable and
opens your draft. Use `--draft` to keep the browser confirmation page closed.
You can add an optional developer verification receipt in the draft editor.

To edit a listing, check the draft and review its current values. Substitute
its actual ID and the `listingRevision` you reviewed for `sub_example` and
`3` below. If the revision changes, review the changes before retrying.

```sh
or3-marketplace status sub_example --json
or3-marketplace apply --resume sub_example --revision 3 --listing ../listing.json
```

For code changes, rebuild the candidate and run `apply . --revise sub_example`
with the new `--candidate` directory. Existing review evidence stays with the
previous revision.

### Using an agent

Use `or3-marketplace skill install --agent codex` or substitute `claude`.
Check with `skill status --agent codex` and remove with
`skill uninstall --agent codex`. The skill uses the CLI's login.

For a portable package, give the agent a new directory for
`check . --prepare --out ../candidate-2 --json`. Review the exact files,
warnings, publisher and destination yourself. For a noninteractive upload,
including `--json`, use `--yes` only after approval. Supply the reviewed
`archiveSha256` and `sourceArchiveSha256` as the two digest variables.

```sh
or3-marketplace apply . --candidate ../candidate-2 --yes --json \
  --expect-package "$PACKAGE_DIGEST" --expect-source "$SOURCE_DIGEST" \
  --origin https://staging.marketplace.or3.chat
```

Stop and review again if either digest changes. An agent can prepare a draft.
Only you can confirm the submission in the browser.

## GitHub updates

Connect a public repository where you have write access. Install or request
the GitHub App, authorize access, and choose a self-contained portable package
with its own Bun lockfile. If your SDK reference is a local absolute path,
run `./node_modules/.bin/or3-plugin vendor-sdk . --sdk-source /path/to/sdk.tgz`
with your trusted SDK archive. Keep the supported SDK range in
`peerDependencies`. Run `bun install` and commit `package.json`,
`.vendor/or3-plugin-sdk.tgz` and the lockfile.

Run `or3-marketplace check . --github` to check dependency pins, build scripts
and file contents against Git before you push. Use a standalone package
without workspace links, install hooks or custom build scripts.

**People with write access can prepare drafts and use your upload quota.**
Signed-in readers of a public repository can download the Actions build
files before Marketplace review. Check your files before every run.

Review the source inventory and merge the generated workflow into the default
branch. Select **Run workflow** on that branch to prepare the first draft.
Pull requests and default-branch pushes run checks. For updates, select
**Prepare update** or opt into protected tags matching the manifest version,
such as `v1.2.3`. Follow the run logs and draft link from the GitHub project.
If the App or Actions is unavailable, use terminal or browser upload.

Rerunning a completed commit returns the same draft and preserves edits.
Start a new run if the branch has advanced. Keep any tag that created a
draft on its original commit. If prompted, select **Update workflow**, then
replace the existing file on GitHub and merge it before running again.
**Pause connection** stops new uploads without deleting drafts or releases.

A published version is immutable. In the standard portable starter, preview
an unused version with `or3-marketplace version 1.2.3`, then apply the edits
with `or3-marketplace version 1.2.3 --write`. Review the changes, run tests and
commit before the next build. Update custom authoring layouts manually.

## 5. Submit and follow review

Use `or3-marketplace status sub_example` or the developer workspace to see
blockers and the next action. Request review access there if you need it.
Complete recent account verification in the browser, then select **Submit for
review** when the checklist allows it. Production requires MFA.

| Status | Next step |
| --- | --- |
| Uploaded / Validating | Wait for independent validation of the uploaded bytes |
| In review | A reviewer evaluates the current listing and trusted evidence |
| Changes requested / Rejected | Address findings and upload a new frozen candidate for code changes |
| Approved | The operator completes signing approval and publication |
| Published | Retain the publication receipt. That version is immutable. |

After staging publication, acquire the signed release on a staging-configured
host, compare its package identity with the publication receipt, and repeat your
interaction check. Staging publication does not publish to production. Use that
environment's separate review and signing process.

Package ZIP paths must be unique. Each local header must name the same file and
compression method as its central-directory entry. Repack an ambiguous archive
and qualify the exact replacement bytes before uploading again.

## Common blockers

| Blocker | Fix |
| --- | --- |
| Dirty source or mismatched dependency inputs | Commit the intended source and lockfile, then create a new candidate |
| Qualification bytes differ | Fix nondeterministic build inputs. Never overwrite the tested archive |
| Plugin ID outside your namespace | Check the signed-in publisher and any operator assignment. For a new ID, use your namespace and regenerate descriptors before freezing. |
| Unsupported permission or runtime | Use the [SDK support table](/documentation/plugins/plugin-sdk#supported-operations) and change the package |
| Receipt mismatch | Upload package, source, and receipt from the same frozen directory |
| Submission ineligible | Resolve developer-profile eligibility with the operator |

Use `or3-marketplace --help` for all options and
`or3-marketplace logout` to revoke the selected CLI login.
See the [CLI reference](/documentation/plugins/plugin-sdk-cli) for packaging commands.

## License and separate service costs

For [OR3 Shop](/documentation/plugins/shop) review, include the license expression and exact LICENSE text in the release. A mandatory `LicenseRef-OR3-Free-To-Users-1.0` term requires a Free offer. With `MIT OR LicenseRef-OR3-Free-To-Users-1.0`, the admin may select MIT as the basis for a plan offer. With `MIT AND LicenseRef-OR3-Free-To-Users-1.0`, both terms apply. Disclose any separate service charges in the marketplace listing’s external cost note.
