# Dependabot Merge

Dependabot pull requests need a review before they merge, and in repositories with `CODEOWNERS` that review has to come from a code owner. A GitHub App can approve, but it can never be a code owner, so the pull request stays blocked even when every check is green. Removing the code-owner requirement would also remove it for people.

This action keeps code owners for people and lets a GitHub App merge Dependabot updates by itself, only after every required check passes. It has no configuration of its own: repositories, merge method and hold labels are inputs that the calling workflow sets.

- [Components](#components)
- [Inputs](#inputs)
- [Usage](#usage)
- [How it works](#how-it-works)
- [Guards](#guards)
- [Prerequisites](#prerequisites)
- [Radius configuration](#radius-configuration)
- [Testing](#testing)
- [Limitations](#limitations)

## Components

| Path | Purpose |
| ---- | ------- |
| [`.github/actions/dependabot-merge/`](./action.yml) | Generic composite action: the script, [`dependabot-merge.mjs`](./dependabot-merge.mjs), and its tests. |
| [`.github/workflows/__dependabot-manager.yml`](../../workflows/__dependabot-manager.yml) | Existing reusable workflow. Its last step runs the action in `mark` mode. |
| [`.github/workflows/dependabot-merger.yml`](../../workflows/dependabot-merger.yml) | Scheduled workflow (every 10 minutes and manual) that runs the action in `merge` mode. Not synced. |

## Inputs

| Input | Mode | Default | Description |
| ----- | ---- | ------- | ----------- |
| `mode` | both | required | `mark` records that the head commit is eligible. `merge` merges the pull requests that have a current record. |
| `github-token` | both | required | GitHub App installation token. `mark` needs `pull-requests: write`. `merge` also needs `contents: write`, and `workflows: write` for updates that change workflow files. |
| `app-slug` | both | required | Slug of the App that owns the token. Only comments by `<slug>[bot]` count as a record. |
| `marker-key` | both | required | Shared secret used to authenticate eligibility records. Use the same App private key in both modes. |
| `repositories` | both | current repository | Comma or newline separated `owner/repo` names. `merge` processes them. `mark` does nothing unless the current repository is listed. |
| `merge-method` | `merge` | `squash` | `squash`, `merge` or `rebase`. The repository and its rules must allow it. |
| `hold-labels` | `merge` | none | Comma or newline separated labels (case-insensitive) that keep a pull request from merging. |
| `eligible` | `mark` | `false` | `true` when your policy allows the update to be merged automatically. |
| `reason` | `mark` | empty | The policy decision, shown in the record and, when the pull request is not eligible, in the comment that explains why. |
| `dry-run` | both | `false` | Log what would change and change nothing. |

Outputs: `outcome` (`mark`: `skipped`, `stale`, `cleared` or `marked`) and `merged` (`merge`: comma-separated pull requests that were merged).

The guards below are not inputs on purpose. Loosening them would let someone other than Dependabot ride the bypass.

## Usage

Record eligibility in the workflow that runs for each Dependabot pull request, after your own policy decided:

```yaml
- uses: radius-project/.github/.github/actions/dependabot-merge@main
  with:
    mode: mark
    github-token: ${{ steps.app-token.outputs.token }}
    app-slug: ${{ steps.app-token.outputs.app-slug }}
    marker-key: ${{ secrets.DEPENDABOT_MANAGER_BOT_PRIVATE_KEY }}
    eligible: ${{ steps.policy.outputs.auto_manage }}
    reason: ${{ steps.policy.outputs.reason }}
    repositories: ${{ vars.DEPENDABOT_MERGE_REPOSITORIES }}
```

Merge on a schedule. Scheduled runs cannot read Dependabot secrets, so mint the token from Actions secrets:

```yaml
- uses: radius-project/.github/.github/actions/dependabot-merge@main
  with:
    mode: merge
    github-token: ${{ steps.app-token.outputs.token }}
    app-slug: ${{ steps.app-token.outputs.app-slug }}
    marker-key: ${{ secrets.DEPENDABOT_MANAGER_BOT_PRIVATE_KEY }}
    repositories: ${{ vars.DEPENDABOT_MERGE_REPOSITORIES }}
    merge-method: squash
    hold-labels: |
      pr:do-not-merge
      pr:needs-author-response
```

## How it works

```mermaid
sequenceDiagram
    participant D as Dependabot
    participant M as Mark (each PR)
    participant P as Pull request
    participant S as Merge (scheduled)
    D->>P: Opens or updates a PR
    M->>M: Policy allows it? Guards pass?
    M->>P: Comment by the App: eligible at <head SHA>
    S->>P: Marker current? Guards pass? No holds?
    S->>P: Merge pinned to the head SHA
    Note over P: Required checks and signatures still apply.<br/>The merge is refused until they pass.
```

1. **Mark.** After your policy decides that an update is allowed, `mark` checks the [guards](#guards) and writes one comment, owned by the App, whose first line is an HMAC-signed marker bound to the pull request and head SHA. A new push changes the head SHA, so the old comment no longer matches. A run for the new commit rewrites it, or removes it when the commit is not eligible.
2. **Merge.** `merge` lists the open Dependabot pull requests of each repository. For every one with a comment that matches its current head SHA, it checks the guards again and merges with the head SHA as the precondition. GitHub refuses when a required check is pending or failing, or when the branch is behind. The pull request is skipped and tried again on the next run.
3. **Explain.** When a Dependabot pull request is not eligible, the App keeps one more comment with a single sentence that gives the reason the decision already used, for example `Not eligible for automatic merge: major update.` When `merge` finds a hold or a failed guard on a pull request that still has a current record, the sentence is `Automatic merge is on hold: the pull request has the pr:do-not-merge label.` When GitHub refuses the merge, it quotes the first sentence of GitHub's message (the line after a ruleset's `Repository rule violations found` header when there is one), for example `Automatic merge is on hold: GitHub refused the merge and said Required status check build is expected.`, or says only `GitHub has not allowed the merge yet.` when the response gives no message. Links and mentions are never copied. The record stays in these cases, so the pull request merges once the cause is gone. The comment is rewritten when the reason changes, left alone when it does not, and deleted when the pull request is eligible again, after it has been merged, or when the policy gave no decision for a new commit. A hold comment found without a current record, for example after the manager and merger raced, is removed by the next merge run. A missing or outdated record gets no new comment, because nothing has been decided yet. Dry runs write nothing.

Auto-merge and the merge queue do not honor a ruleset bypass, which is why the merge is an explicit API call and not `gh pr merge --auto`.

## Guards

Bypass applies to the whole pull request rule, so the automation must be sure the pull request is only Dependabot's work. Both modes check:

- The author is `dependabot[bot]`, the branch is a `dependabot/` branch in the same repository, and the base is the default branch.
- Every commit is authored by `dependabot[bot]`, committed by it or by GitHub, and has a verified signature. The number of commits matches what GitHub reports.
- The newest push to the branch in the repository activity feed was made by `dependabot[bot]` and ends at the head commit. Commit authorship is free text, so this is what stops a person from pushing a commit under Dependabot's name.

The merger also requires that:

- The marker comment was written by the App (`<slug>[bot]`) and its HMAC matches the PR, head SHA and shared secret. Repository writers can edit comments, so the author alone is not sufficient.
- The pull request is not a draft and has none of the `hold-labels`.
- No reviewer has requested changes and every review conversation is resolved, because the bypass would otherwise override them.

`mark` additionally requires the workflow to have been triggered by `dependabot[bot]`. Editing the marker invalidates its HMAC; deleting it only prevents that PR from being merged until a fresh eligible run writes a new marker. The explanatory comment is never authorization: it has no signature, starts with a different hidden prefix, and `merge` never reads it.

## Prerequisites

Bypass is granted per ruleset, and the rules of all matching rulesets add up. So the review rule has to sit alone in a ruleset that the App can bypass, and the checks must stay in rulesets the App cannot.

1. **Org ruleset.** One organization ruleset that contains only the pull request review rule, with the App as a bypass actor in `pull_request` mode, targeting the default branch of the repositories that take part.
2. **No repository-level review rule.** A repository whose own ruleset still has a pull request rule keeps blocking the App, because that rule has no bypass for it. Remove the rule there. Keep the required checks, signatures and the other rules in the repository ruleset.
3. **App.** Installed on the repositories, with `contents: write`, `pull-requests: write`, `issues: write` and `workflows: write`. The last permission is needed to merge updates that change workflow files.
4. **Credentials for `merge`.** Scheduled workflows cannot read Dependabot secrets, so store the App credentials as **Actions** secrets, limited to the repository that runs the merger. The private key can mint tokens for every repository the App is installed on.

## Radius configuration

| Setting | Where | Value |
| ------- | ----- | ----- |
| Repositories | Organization Actions variable `DEPENDABOT_MERGE_REPOSITORIES` | Comma or newline separated `owner/repo` names. Visible to `.github` and every listed repository. Both workflows are skipped while it is empty. |
| Credentials | Organization Actions secrets `DEPENDABOT_MANAGER_BOT_CLIENT_ID`, `DEPENDABOT_MANAGER_BOT_PRIVATE_KEY` | Visible to `.github`. |
| Hold labels, merge method | [`dependabot-merger.yml`](../../workflows/dependabot-merger.yml) | Uses `pr:do-not-merge` and `pr:needs-author-response` for every repository; merges with `squash`. |

The merger does not resolve repository-specific `PR_STATUS_LABELS` overrides. To recognize other hold names, update the workflow's `hold-labels` input.

To enroll a repository, make sure it meets the [prerequisites](#prerequisites) and add it to the variable. Existing open PRs need a fresh Dependabot `synchronize` run to receive an eligibility marker; comment `@dependabot rebase` on each eligible PR after enrollment. After upgrading from unsigned markers, also trigger a fresh manager run for each existing eligible PR; old markers are intentionally rejected. To stop merging in a repository, remove it. Open pull requests then wait for a human review again.

The **Dependabot Manager** workflow records eligibility, and explains why a pull request is not eligible, only in the listed repositories. It still approves and enables auto-merge everywhere, so repositories that are not listed behave as before.

## Testing

Run the unit tests with Node.js 20 or later. The **Test Actions** workflow runs them on pull requests that change `.github/actions/`.

```bash
node --test .github/actions/dependabot-merge/dependabot-merge.test.mjs
```

To check the repositories without merging anything, run the **Dependabot Merger** workflow manually with **dry-run** checked. The job summary lists each Dependabot pull request, whether local eligibility checks passed, and why not. A dry run does not ask GitHub whether its checks and other merge preconditions currently allow the merge.

## Limitations

- A branch that is behind the default branch is skipped, because required checks must pass on an up-to-date branch and the merger does not update branches. Comment `@dependabot rebase` on the pull request to refresh it.
- Merging can lag by up to about 10 minutes after the last check passes. Scheduled runs can also be delayed by GitHub.
- A pull request whose checks never pass stays open and is skipped each run.
- The marker is a comment, so deleting it stops the merge until the next Dependabot Manager run for that commit.
