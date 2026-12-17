---
name: or3-marketplace-submit
description: Use the OR3 Marketplace CLI to check a plugin or portable app, link GitHub, prepare or repair a submission draft, or check its review status. Publication and host installation are separate actions.
---

# OR3 Marketplace submissions

Run `or3-marketplace check . --json` from the package root to identify missing build inputs. Use the returned rules, file paths and fixes. For a portable package, freeze the exact bytes with `or3-marketplace check . --prepare --out <new-private-directory> --json` outside the repository. For trusted-host packages, use `check . --trusted-package <package.zip> --source-archive <archive> --json` and verify the source independently. Only an `exact: true` result describes the files to upload. Confirm the package ID, version, profile, warnings, both archive inventories and both digests. Inspect unexpected files. A draft is private, but anyone can download the source archive after publication. Rebuild and obtain new approval after any change.

Use the developer’s chosen marketplace origin for every authenticated command. Check `or3-marketplace auth status --json --origin <origin>`. If login is needed, direct the developer to `or3-marketplace login --origin <origin>` or `or3-marketplace login --device --origin <origin>` on a remote machine. Let them handle browser approval. Never request or read credentials. If a profile is missing, use the returned setup link. Pending review access still allows drafts.

For GitHub import or updates, run `or3-marketplace check . --github --json` first. Explain any blockers. Warn that repository writers can start drafts and public repository readers can download Actions artifacts before Marketplace review. Run `or3-marketplace link --origin <origin>` when requested. Let the developer select the public repository and approve the connection and workflow. Use the returned next steps.

Before sending files, show the destination, publisher, version and files to the developer. Only use `--yes` with their explicit authorization for those files and destination. Ask for missing author decisions such as license, notices, privacy and support links, or costs. Keep unknown facts for the draft editor.

```sh
or3-marketplace apply . --candidate <new-private-directory> --yes --expect-package <archiveSha256> --expect-source <sourceArchiveSha256> --json --non-interactive --origin <origin>
```

For a trusted-host package, replace the candidate option with the same two archive options you checked. Add `--listing <file>` for approved metadata or `--draft` to leave the confirmation page closed. If a draft URL or ID was returned, keep it. For authorized listing edits, use status and review the current values on the linked draft with the developer. Use the reviewed listing revision when resuming. Never take a newer revision number from a conflict message without checking what changed.

```sh
or3-marketplace status <id> --json --origin <origin>
or3-marketplace apply --resume <id> --revision <listingRevision> --listing <file> --json --non-interactive --origin <origin>
```

Report the server-confirmed status, draft link, blockers and next action. Final submission requires the developer to review and confirm in their browser. Check status without changing a draft. Never report a saved draft as submitted.

## Follow automatic validation

After **Submit for review**, keep the original submission ID and origin. Check the detail page or use the status command above. The browser checklist is a preflight. It cannot establish that server validation passed.

| Status | Next action |
| --- | --- |
| `draft` | Check listing blockers and final confirmation. Drafts stay private and do not enter the queue. |
| `uploaded` | Queued for the scheduled validator. Both portable and trusted-host submissions are picked up automatically. |
| `validating` | A runner claimed this revision. Temporary infrastructure failures can retry automatically. |
| `changes_requested` | Read the validator findings or reviewer feedback for this revision. Fix the reported failures and recheck affected archives before submitting a revision. |
| `in_review` | Validation passed. Report the review URL. Approval, signing and publication are separate. |

The automatic runner accepts package and source archives up to 8 MiB each. Packages expanding beyond 8 MiB also need manual validation. Contact the operator for larger submissions.

If progress stalls across several minute ticks, retain the ID, revision, profile, origin, archive hashes and last status time. Ask the operator to check the private runner schedule, deferred stage and container availability in the Marketplace runner guide. Never create a duplicate submission, change review state or supply evidence by hand to clear a queue.
