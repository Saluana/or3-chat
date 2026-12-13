# OR3 Marketplace CLI

Check a plugin or portable app, prepare a private Marketplace draft, and follow
review from the terminal. You approve the submission in your browser.

## Get started

You'll need Node.js 22 or newer, npm, Bun 1.3.14 or newer, and Git. If your
Marketplace offers a CLI download, use the URL shown there. For example, on a
staging instance serving the CLI, run

```sh
npm install -g --ignore-scripts https://staging.marketplace.or3.chat/downloads/or3-marketplace.tgz
or3-marketplace --help
```

The package is currently local. There is no public npm release. If the download
is unavailable, run `bun run marketplace:submit -- check /path/to/plugin` from
an OR3 Chat checkout with dependencies installed. Replace `or3-marketplace`
in the examples with `bun run marketplace:submit --` and pass absolute paths.

Check `or3-marketplace --help` for your default destination. Site downloads
target their own Marketplace. Source commands default to staging and manual
`npm pack` builds default to production. To override, pass `--origin` with the
full HTTPS origin to each command. Each destination has its own login and drafts.

From a clean, committed portable project with its own Bun lockfile, run

```sh
or3-marketplace check .
or3-marketplace apply .
```

`check` reads local inputs without signing in or uploading. Interactive
`apply` signs you in if needed, checks the publisher and version, builds
and qualifies the candidate, then asks before uploading. Review the destination,
publisher, warnings, and every file. **After publication anyone can download
the source archive.** Remove credentials, notes and unintended files, then
rebuild. Automated checks cannot find every secret.

Create your developer profile at the link provided if needed. Use an ID in your
namespace, such as `my-tools.greeting`, or an ID assigned by the operator.
You can request review access in the developer workspace and prepare drafts
while waiting. Answer the listing prompts or press Enter to finish in the
browser. Use `--draft` to leave the browser confirmation page closed.

## Sign in and sign out

- `or3-marketplace login` reuses a valid session or opens browser approval.
  Use `login --switch` to change accounts and `whoami` to check your identity.
- For SSH, run `or3-marketplace login --device`. Open the displayed URL and
  approve only the code that matches your terminal.
- The CLI prefers the OS credential store. Where unavailable, explicitly use
  `login --credential-store file` to save credentials in private user
  configuration. Never commit this directory. To switch back after file logout,
  use `login --credential-store system --switch`.
- `or3-marketplace logout` revokes the selected login. For a lost machine or
  failed revocation, disconnect the terminal in Marketplace **Account**.

## Freeze files and resume a draft

Use a new directory outside the repository. Qualification includes a clean
rebuild and may need access to dependency registries.

```sh
or3-marketplace check . --prepare --out ../candidate-1
or3-marketplace apply . --candidate ../candidate-1 --listing ../listing.json
or3-marketplace status my-tools.greeting
```

The optional listing file contains top-level values such as `category`,
`privacyUrl` and `supportUrl`. Review the linked draft before editing.
For example, if the saved ID is `sub_example` and its listing revision is 3, run

```sh
or3-marketplace status sub_example --json
or3-marketplace apply --resume sub_example --revision 3 --listing ../listing.json
```

On a conflict, review what changed before using the newer revision. Use
`apply . --revise sub_example` for replacement files. Only **Submit for review**
in the browser sends a draft to reviewers. Complete recent verification
including MFA in production. Use `status sub_example --wait --timeout 180` to
wait up to three minutes for browser confirmation.

For a trusted-host plugin with a host client, independently verify your built
ZIP and matching source archive against the checkout. The CLI cannot establish
Git provenance for those archives. Use `check`, then `apply`, with
`--trusted-package ../package.zip --source-archive ../source.zip` on both
commands. Server-only plugins are unsupported.

## Give an agent the submission skill

```sh
or3-marketplace skill install --agent codex
or3-marketplace skill status --agent codex
or3-marketplace skill uninstall --agent codex
```

Use `--agent claude` for Claude. The bundled `or3-marketplace-submit` skill
uses the CLI's authorized session. Never give an agent tokens or a device code.

Use `auth status --json` to check the account. Ask the developer to sign in
if needed. Run `check . --prepare --out ../candidate-1 --json` and require
`exact: true`. Show both inventories, warnings, destination and publisher.
After explicit approval, set the two variables to the reviewed `archiveSha256`
and `sourceArchiveSha256` strings, including their `sha256-` prefixes.

```sh
or3-marketplace apply . --candidate ../candidate-1 --yes --json \
  --expect-package "$PACKAGE_DIGEST" --expect-source "$SOURCE_DIGEST" \
  --origin https://staging.marketplace.or3.chat
```

`--json` disables prompts and prints one result on stdout. Both digests are
required for noninteractive uploads with `--yes`. Stop if either changes.
Report the saved draft URL, blockers and next action. Check `status` before
claiming a submission entered review.

## GitHub imports and updates

Run `or3-marketplace check . --github` before the first connection and before
updates. It checks the package rules and matches checkout bytes with Git.
When GitHub import is available, run `or3-marketplace link .` from a public
repository. Authorize the GitHub App for the selected repository, confirm the
standalone portable package root and source files, then review and merge the
generated workflow. Use **Run workflow** on the default branch for the first
draft or **Prepare update** for the next. Pull requests and default-branch
pushes run checks. Optionally enable protected tags matching the manifest,
such as `v1.2.3`, to prepare drafts. Every draft still needs browser approval.

Anyone with write access can start a run and consume your quota. Signed-in
repository readers can download the Actions artifact before OR3 review.
Rerun an unchanged commit to resume its draft. If the branch moved, start a
new run from its latest commit. To update a workflow, use **Update workflow**
on the project and replace the existing caller file on GitHub.

For the standard portable starter, preview an unused version with
`or3-marketplace version 1.2.3`, then run `or3-marketplace version 1.2.3 --write`
to edit the files. Review the diff, test and commit before building. For a
custom layout, update your authoring files and regenerate descriptors manually.
