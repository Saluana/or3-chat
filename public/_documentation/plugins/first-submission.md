# Submit your first plugin or app

You'll need a working portable plugin or app like the
[greeting app](/documentation/plugins/first-plugin), Git, Node.js 22+ and
Bun 1.3.14+.

## 1. Set up your account

Open **Developers** in OR3 Marketplace and create your profile. For a
plugin ID like `my-tools.greeting`, choose `my-tools` as your namespace.

- **Already have the files?** Select **Start submission**, choose your
  package, source archive and SDK receipt, then select **Upload and create
  draft**. Skip to step 4.
- **Working from source?** Expand **Use the terminal or install an agent
  skill** and run the CLI install command. Continue with step 2.

## 2. Check your files

In the folder containing `or3.manifest.json`, declare your license in the
manifest and put its terms in `LICENSE`. Add `THIRD_PARTY_NOTICES` with
the required credits. A portable app bundles the MIT-licensed OR3 SDK, so
include the SDK's `LICENSE` text.

For the greeting app, set `license` on `baseManifest` in
`.authoring/profile.config.mjs`, then run `bun run profile:generate`.

Test your app, commit your source, generated files and Bun lockfile, then
check the project offline.

```sh
or3-marketplace check .
```

If you see `ready`, continue even if listing details are missing. Otherwise,
fix the reported issue, commit and check again.

## 3. Create a private draft

```sh
or3-marketplace apply .
```

Sign in through your browser if prompted. Check the account, destination
and both file lists for anything unexpected. Remove any secrets before
uploading. **Anyone can download the approved source after publication.**

Type `y` to upload. Press Enter at each listing prompt to finish in your
browser. Your draft stays private until you send it for review.

## 4. Send it for review

Choose a category and add HTTPS links for support and privacy. Public
README sections work. Explain any external costs if prompted.

If you see **Request review access**, select it, describe what you’re
building and choose **Send request**. Your draft stays private and you can
keep editing while you wait.

With review access, finish the checklist, verify your account and select
**Submit for review**. Look for **Submitted · awaiting validation**.
Track progress with `or3-marketplace status`.

## Optional shortcuts

**Use an agent.** Run `or3-marketplace skill install --agent codex` or
replace `codex` with `claude`. Try asking “Check this project for OR3
Marketplace and show me the files before you upload anything.”

**Update from GitHub.** If **Import from GitHub** is enabled, push a new,
tested version to your public repository after your first release. Then run

```sh
or3-marketplace check . --github
or3-marketplace link .
```

Connect the repository and merge the generated workflow once. Repository
readers can download [build files](/documentation/plugins/publish#github-updates)
before review. In GitHub Actions, select **Run workflow** on the default
branch. Open the linked draft and repeat step 4.
