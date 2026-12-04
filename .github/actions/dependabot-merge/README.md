# Dependabot Merge

Dependabot pull requests need a review before they merge, and in repositories with `CODEOWNERS` that review has to come from a code owner. A GitHub App can approve, but it can never be a code owner, so the pull request stays blocked even when every check is green. Removing the code-owner requirement would also remove it for people.

On branches with a required merge queue, the App waits for code-owner approval and submits the eligible Dependabot head to GitHub's queue. GitHub tests the merge-group candidate against the latest base before landing it. On branches without a required queue, the App can still merge eligible updates directly using its review-rule bypass.

- [Components](#components)
- [Inputs](#inputs)
- [Usage](#usage)
- [How it works](#how-it-works)
- [Guards](#guards)
- [Prerequisites](#prerequisites)
- [Radius configuration](#radius-configuration)
- [Wellknown cutover](#wellknown-cutover)
- [Testing](#testing)
- [Limitations](#limitations)

## Components

| Path | Purpose |
| ---- | ------- |
| [`.github/actions/dependabot-merge/`](./action.yml) | Generic composite action: the script, [`dependabot-merge.mjs`](./dependabot-merge.mjs), and its tests. |
| [`.github/workflows/__dependabot-manager.yml`](../../workflows/__dependabot-manager.yml) | Runs `mark` and leaves queue admission to the scheduler for enrolled queue branches. |
| [`.github/workflows/dependabot-merger.yml`](../../workflows/dependabot-merger.yml) | Hourly and manual workflow that runs the action in `merge` mode. Not synced. |

## Inputs

| Input | Mode | Default | Description |
| ----- | ---- | ------- | ----------- |
| `mode` | all | required | `route` reads the enrolled PR's target rules. `mark` records the eligible head. `merge` processes PRs with a current record. |
| `github-token` | all | required | GitHub App installation token. `route` only reads PRs and branch rules. `mark` needs `pull-requests: write`. `merge` also needs `contents: write`, and `workflows: write` for updates that change workflow files. |
| `app-slug` | `mark`, `merge` | required | Slug of the App that owns the token. Only comments by `<slug>[bot]` count as a record. |
| `marker-key` | `mark`, `merge` | required | Shared secret used to authenticate eligibility records. Use the same App private key in both modes; do not pass it to `route`. |
| `repositories` | all | current repository | Comma or newline separated `owner/repo` names. `merge` processes them. `mark` does nothing unless the current repository is listed; `route` leaves unenrolled repositories on their existing path. |
| `queue-repositories` | `merge` | empty | Enrolled repositories where the scheduler may submit one PR per run to a required queue. Other queue repositories wait for maintainers. Does not determine whether a queue is required. |
| `merge-method` | `merge` | `squash` | `squash`, `merge` or `rebase`. The repository and its rules must allow it. |
| `hold-labels` | `merge` | none | Comma or newline separated labels (case-insensitive) that keep a pull request from merging. |
| `eligible` | `mark` | `false` | `true` when your policy allows the update to be merged automatically. |
| `reason` | `mark` | empty | The policy decision, shown in the record and, when the pull request is not eligible, in the comment that explains why. |
| `dry-run` | `mark`, `merge` | `false` | Log what would change and change nothing. |

Outputs: `outcome` (`mark`: `skipped`, `stale`, `cleared` or `marked`), `queue-required` (`route`: whether an enrolled branch requires a queue) and `merged` (`merge`: only directly merged PRs; a `queued` summary row is not a merge).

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
    queue-repositories: |
      radius-project/radius
      radius-project/wellknown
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
    alt Required queue and enabled for scheduled admission
        S->>P: Required review and head checks passed? Enqueue this SHA
        Note over P: GitHub tests the merge group and lands it if green
    else No queue rule
        S->>P: Direct merge pinned to the head SHA
    end
```

1. **Mark.** After your policy decides that an update is allowed, `mark` checks the [guards](#guards) and writes one comment, owned by the App, whose first line is an HMAC-signed marker bound to the pull request and head SHA. A new push changes the head SHA, so the old comment no longer matches. A run for the new commit rewrites it, or removes it when the commit is not eligible.
2. **Route by branch rules.** The scheduler reads the active rules for the enrolled repository's default branch, including organization rules. A failed lookup stops work in that repository. With no `merge_queue` rule, the merger rechecks the guards and calls the existing direct merge API, pinned to the head SHA. That API does **not** pin the base; a strict-check setting alone is not a queue-equivalent freshness guarantee.
3. **Required queue.** For repositories enabled for scheduled admission, the scheduler considers the oldest PR number first. It skips unready, conflicting or already queued PRs. It requires the GitHub review decision to be `APPROVED`, a current human approving review, and passing required checks on the marked head from their configured providers. It makes at most one `enqueuePullRequest` attempt per repository per run, with `expectedHeadOid` set to the marker SHA. GitHub enforces applicable reviews (including code owners) and checks at admission. A rejection or uncertain response never falls back to direct merge.
4. **Landing and retry.** The service, not this action, tests the merge group with the latest base and preceding queue entries. Required CI providers must report on `merge_group`. A failed or missing required result prevents landing. If GitHub removes a head for `failed_checks`, the scheduler does not automatically enqueue it again; Dependabot must publish a new head, or a maintainer can retry it manually in GitHub. The scheduler does not push, rebase or rewrite a marker to keep a PR fresh.
5. **Explain.** The App keeps at most one explanation alongside the eligibility record, for example `Not eligible for automatic merge: major update.` or `Automatic merge is on hold: the pull request has the pr:do-not-merge label.` If GitHub refuses a direct merge, the note quotes the first sentence of the blocking rule or response, without links or mentions. If GitHub gives no reason, the note says only `GitHub has not allowed the merge yet.` The App updates the note only when its reason changes. It clears an obsolete note on a new policy decision, after a successful direct merge, or when local holds and guards clear before queue admission. Queue-specific waits and refusals appear in the run summary. Without a current record, the scheduler removes stale hold notes but never adds a new one. Dry runs write nothing.

The original App approval is not a code-owner approval. Queue admission doesn't depend on a bypass. No App update is pushed to the PR, so this handoff itself neither stales an approval nor invalidates its marker. If Dependabot pushes again, the old marker no longer matches and GitHub can dismiss stale reviews.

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

**Queue branches** need a working native queue, genuine required reviews, and CI providers that report all required contexts on the merge group as well as on the PR head. Queue admission uses no ruleset bypass.

**Non-queue branches** that use the direct merge path need the first two ruleset settings below. Bypass is granted per ruleset: the review rule must sit alone in a ruleset that the App can bypass, and the checks must stay in rulesets the App cannot bypass.

1. **Org ruleset.** One organization ruleset that contains only the pull request review rule, with the App as a bypass actor in `pull_request` mode, targeting the default branch of the repositories that take part.
2. **No repository-level review rule.** A repository whose own ruleset still has a pull request rule keeps blocking the App, because that rule has no bypass for it. Remove the rule there. Keep the required checks, signatures and the other rules in the repository ruleset.
3. **App (both paths).** Installed on the repositories, with `metadata: read`, `contents: write`, `pull-requests: write`, `checks: read`, `statuses: read`, `issues: write`, `workflows: write` and `vulnerability-alerts: read` (Dependabot alerts). The scheduler requests metadata, contents, pull requests, checks, statuses and workflows permissions. The per-PR manager requests contents, pull requests, issues and vulnerability alerts for metadata lookup, approval and security labels. Metadata access is included automatically in installation tokens. Do not remove the read permissions needed to verify required checks or the workflows permission needed for workflow updates.
4. **Credentials for `merge`.** Scheduled workflows cannot read Dependabot secrets, so store the App credentials as **Actions** secrets, limited to the repository that runs the merger. The private key can mint tokens for every repository the App is installed on.

## Radius configuration

| Setting | Where | Value |
| ------- | ----- | ----- |
| Repositories | Organization Actions variable `DEPENDABOT_MERGE_REPOSITORIES` | Comma or newline separated `owner/repo` names. Visible to `.github` and every listed repository. An empty value disables the scheduler and marker, not the existing per-PR manager. |
| Scheduled queue admission | `queue-repositories` in [`dependabot-merger.yml`](../../workflows/dependabot-merger.yml) | `radius-project/radius` and `radius-project/wellknown`. Queue detection applies to **all** enrolled repositories. Other queue repositories get no direct merge or automatic queue admission from these workflows. |
| Credentials | Organization Actions secrets `DEPENDABOT_MANAGER_BOT_CLIENT_ID`, `DEPENDABOT_MANAGER_BOT_PRIVATE_KEY` | Visible to `.github`. |
| Hold labels, merge method | [`dependabot-merger.yml`](../../workflows/dependabot-merger.yml) | Uses `pr:do-not-merge` and `pr:needs-author-response` for every repository; merges with `squash`. |

The merger does not resolve repository-specific `PR_STATUS_LABELS` overrides. To recognize other hold names, update the workflow's `hold-labels` input.

To enroll a repository, make sure it meets the [prerequisites](#prerequisites) and add it to the variable. Existing open PRs need a fresh Dependabot `synchronize` run to receive an eligibility marker; comment `@dependabot rebase` on each eligible PR after enrollment. After upgrading from unsigned markers, also trigger a fresh manager run for each existing eligible PR; old markers are intentionally rejected. To stop merging in a repository, remove it. Open pull requests then wait for a human review again.

The **Dependabot Manager** records eligibility and explains ineligibility only in enrolled repositories. It does not arm per-PR auto-merge in enrolled queue repositories; unenrolled repositories keep their existing manager behavior. Before rollout, inspect PRs that already have auto-merge enabled or have already entered the queue. Deploying a new workflow does not cancel those requests.

## Wellknown cutover

`wellknown` uses the common policy without an override: eligible non-major updates, including security updates, are approved when there are no maintainer changes and marked only when the Dependabot-only provenance guards also pass. A grouped major or a maintainer-modified update still needs manual handling. Queue admission still requires a genuine current human/code-owner approval; the App's approval cannot replace it.

The retained lint auto-fix can add App-authored commits and latest pushes to Dependabot branches, notably for OpenTofu README regeneration. Even when `fetch-metadata` reports `maintainer-changes: false`, those heads fail the common commit-author/latest-push guards: the manager cannot mark them eligible, and the scheduler independently rejects them. These lint-bot-modified PRs require manual queue admission and merge under the existing review and check requirements. This cutover deliberately preserves both lint auto-fix and the provenance guards; it does not restore per-PR auto-merge or add an App-author exception.

Before the consumer cutover, confirm the App installation covers `wellknown` with the [permissions above](#prerequisites). The existing organization variable must include `radius-project/wellknown` and be visible to both `.github` and `wellknown`. `DEPENDABOT_MANAGER_BOT_CLIENT_ID` and `DEPENDABOT_MANAGER_BOT_PRIVATE_KEY` must be available as **Actions secrets to `.github`** for the scheduler and as **Dependabot secrets to `wellknown`** for the PR workflow. Both sides must use the same App and private key, because the scheduler authenticates the manager's head-bound HMAC marker. The `security` label must exist for the manager's security-label step.

Keep the native queue, squash merging, review rules and required `Check Lint`, `Check Terraform` and `Check PR title` contexts unchanged, and add the shared `spellcheck / Spellcheck` context before the consumer cutover merges; see [Prerequisites and Caveats](../../../eng/SYNC.md#prerequisites-and-caveats). All required contexts must report from the configured GitHub Actions provider on both PR heads and `merge_group`. A missing marker, stale head, missing approval, failing/mismatched check, hold label, unresolved review or inaccessible queue/rule state must block admission. A head removed for failed merge-group checks needs a new Dependabot head before automatic retry.

1. Merge the central scheduler routing and sync enrollment first. Routing alone cannot admit a PR without a valid App-authored eligibility marker.
2. In one consumer change, add the exact published [`workflow-templates/dependabot-manager.yml`](../../../workflow-templates/dependabot-manager.yml) at `.github/workflows/dependabot-manager.yml` and remove the embedded manager from `.github/workflows/pr.yml`. Preserve the separate lint auto-fix. Do not merge a generated sync-only manager-addition PR while the embedded manager exists; reconcile that sync PR after the atomic replacement.
3. Review any existing auto-merge requests or queue entries separately; the cutover does not cancel them. Existing eligible PRs need a fresh Dependabot-triggered `synchronize` event to receive a marker for their current head. A run whose `github.actor` is not `dependabot[bot]` cannot mark eligibility. Let the existing schedule process eligible marked PRs after the cutover; no settings change or manual dispatch is part of this migration.

## Testing

Run the unit tests with Node.js 20 or later. The **Test Actions** workflow runs them on pull requests that change `.github/actions/`.

```bash
node --test .github/actions/dependabot-merge/dependabot-merge.test.mjs
```

For the pilot, select `radius-project/radius` and **dry-run** in the **Dependabot Merger** workflow. `would-queue` means the local admission checks passed; no admission, branch update or merge was requested. In a subsequent live pilot, `queued` confirms admission only: inspect the merge-group SHA and its required checks for the landing result. A non-queue dry run still does not test GitHub's direct-merge readiness.

## Limitations

- The native queue avoids pushing to Dependabot's branch. It does not eliminate the wait for a human code-owner review, the next scheduler run, or merge-group CI. GitHub can delay scheduled runs.
- A pull request whose checks never pass stays open and is skipped each run.
- The marker is a comment, so deleting it stops the merge until the next Dependabot Manager run for that commit.
