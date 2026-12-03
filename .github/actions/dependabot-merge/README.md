# Dependabot Merge

Dependabot pull requests need a review before they merge, and in repositories with `CODEOWNERS` that review has to come from a code owner. A GitHub App can approve, but it can never be a code owner, so the pull request stays blocked even when every check is green. Removing the code-owner requirement would also remove it for people.

This automation keeps code owners for people and lets the **radius-dependabot-manager** App merge Dependabot updates by itself, only after every required check passes.

- [Components](#components)
- [How it works](#how-it-works)
- [Guards](#guards)
- [Setup](#setup)
- [Enroll a repository](#enroll-a-repository)
- [Testing](#testing)
- [Limitations](#limitations)

## Components

| Path | Purpose |
| ---- | ------- |
| [`.github/actions/dependabot-merge/`](./action.yml) | Composite action holding the script, [`dependabot-merge.mjs`](./dependabot-merge.mjs), its tests, and the list of enrolled repositories, [`config.json`](./config.json). |
| [`.github/workflows/__dependabot-manager.yml`](../../workflows/__dependabot-manager.yml) | Existing reusable workflow. Its last step runs the action in `mark` mode. |
| [`.github/workflows/dependabot-merger.yml`](../../workflows/dependabot-merger.yml) | Scheduled workflow (every 10 minutes and manual) that runs the action in `merge` mode. Not synced. |
| [`eng/rulesets/`](../../../eng/rulesets/README.md) | The organization ruleset that gives the App its bypass of the review rule, and the script that applies it. |

## How it works

```mermaid
sequenceDiagram
    participant D as Dependabot
    participant M as Dependabot Manager (each PR)
    participant P as Pull request
    participant S as Dependabot Merger (every 10 min)
    D->>P: Opens or updates a PR
    M->>M: Policy allows it? Guards pass?
    M->>P: Comment by the App: eligible at <head SHA>
    S->>P: Marker current? Guards pass? No holds?
    S->>P: Squash-merge pinned to the head SHA
    Note over P: Required checks and signatures still apply.<br/>The merge is refused until they pass.
```

1. **Mark.** The existing Dependabot Manager workflow decides, as before, whether an update is allowed (everything except major updates and maintainer changes). For an enrolled repository it then checks the [guards](#guards) and writes one comment, owned by the App, that starts with `<!-- dependabot-merge:eligible sha=<head SHA> -->`. A new push changes the head SHA, so the old comment no longer matches. A run for the new commit rewrites it, or removes it when the commit is not eligible.
2. **Merge.** The scheduled workflow lists the open Dependabot pull requests of each enrolled repository. For every one with a comment that matches its current head SHA, it checks the guards again and merges with `squash` and the head SHA as the precondition. GitHub refuses when a required check is pending or failing, or when the branch is behind. The pull request is skipped and tried again on the next run.

Auto-merge and the merge queue do not honor a ruleset bypass, which is why the merge is an explicit API call and not `gh pr merge --auto`. The manager still enables auto-merge and approves, so repositories that are not enrolled behave as before.

The review rule lives in its own organization ruleset, with the App as a bypass actor. The repositories' own rulesets keep the required checks and have no pull request rule, so the App can skip the review but never the checks. See [`eng/rulesets/`](../../../eng/rulesets/README.md).

## Guards

Bypass applies to the whole pull request rule, so the automation must be sure the pull request is only Dependabot's work. Both modes check:

- The author is `dependabot[bot]`, the branch is a `dependabot/` branch in the same repository, and the base is the default branch.
- Every commit is authored by `dependabot[bot]`, committed by it or by GitHub, and has a verified signature. The number of commits matches what GitHub reports.
- The newest push to the branch in the repository activity feed was made by `dependabot[bot]` and ends at the head commit. Commit authorship is free text, so this is what stops a person from pushing a commit under Dependabot's name.

The merger also requires that:

- The marker comment was written by the App (`<slug>[bot]`), not by anyone else.
- The pull request is not a draft and does not have the `pr:do-not-merge` or `pr:needs-author-response` label.
- No reviewer has requested changes and every review conversation is resolved, because the bypass would otherwise override them.

`mark` additionally requires the workflow to have been triggered by `dependabot[bot]`. A person with write access can still edit the App's comment, but the merger re-checks the guards, so it cannot make a pull request that fails them mergeable.

## Setup

Done once for the organization.

1. **Secrets.** Scheduled workflows cannot read Dependabot secrets. Store the App credentials as organization **Actions** secrets `DEPENDABOT_MANAGER_BOT_CLIENT_ID` and `DEPENDABOT_MANAGER_BOT_PRIVATE_KEY`, in addition to the Dependabot secrets of the same names that pull request workflows read. Limit the Actions secrets to **Selected repositories** with `.github` selected, because the private key can mint tokens for every repository the App is installed on.
2. **App permissions.** The App needs `contents: write`, `pull-requests: write`, `issues: write` and `workflows: write`. The last one is required to merge updates that change workflow files, such as GitHub Actions bumps.
3. **Rulesets.** Apply the organization ruleset in [`eng/rulesets/`](../../../eng/rulesets/README.md), and remove the pull request rule from the repository rulesets of the repositories it covers.

## Enroll a repository

Add `owner/repo` to [`config.json`](./config.json). Both the marker writer and the merger read the same list, so a repository that is not listed is never touched. Before enrolling:

- The repository must be covered by the organization ruleset, and its own `main` ruleset must not contain a pull request rule. See [Add a repository](../../../eng/rulesets/README.md#add-a-repository). A rule in a repository ruleset still applies to the App, because bypass is per ruleset.
- The App must be installed on it.

To stop merging in a repository, remove it from `config.json`. Open pull requests then wait for a human review again.

## Testing

Run the unit tests with Node.js 20 or later. The **Test Actions** workflow runs them on pull requests that change `.github/actions/`.

```bash
node --test .github/actions/dependabot-merge/dependabot-merge.test.mjs
```

To check a repository without merging anything, run the **Dependabot Merger** workflow manually with **dry-run** checked. The job summary lists each Dependabot pull request, whether it would merge, and why not.

## Limitations

- A branch that is behind the default branch is skipped, because required checks must pass on an up-to-date branch and the merger does not update branches. Comment `@dependabot rebase` on the pull request to refresh it.
- Merging can lag by up to about 10 minutes after the last check passes. Scheduled runs can also be delayed by GitHub.
- A pull request whose checks never pass stays open and is skipped each run.
- The marker is a comment, so deleting it stops the merge until the next Dependabot Manager run for that commit.
