# Workflow Templates

- [Creating workflow templates for your organization](https://docs.github.com/en/actions/how-tos/reuse-automations/create-workflow-templates)
- [Metadata file requirements](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#metadata-file-requirements)

The [shared baseline](../eng/SYNC.md#baseline-files) enrolls all 20 cohort repositories. Eight workflow files use an explicit directory allowlist; spellcheck retains its `.yaml` destination through a separate mapping, and the shared labels group supplies its three workflows. This README, UI metadata and opt-in workflows are not copied by the directory mapping; repository-owned workflows are never deleted. Cohort-wide Dependabot manager enrollment proposes a reviewable downstream PR, not credential readiness. In particular, `internal-issues` and `on-call` must not merge that PR before an administrator verifies the [App and Dependabot-secret prerequisites](../eng/SYNC.md#prerequisites-and-caveats). Release backports remain opt-in for their App secrets; CodeQL stays repository-specific.

## PR titles

[`pr-title.yml`](./pr-title.yml) validates Conventional Commit PR titles, including fork title edits, using metadata-only `pull_request_target`. One direct job retains the exact `Check PR title` name, with event-specific steps so no same-named skipped job can confuse required checks. Validation failures post an explicit failure for `action-semantic-pull-request`, and merge groups post success for that context. Neither trigger has a branch filter and merge-group runs are never cancelled by concurrency. No PR code is checked out or executed. See [Conventional PR Titles](../eng/SYNC.md#conventional-pr-titles).

## Stale pull requests

[`close-stale-prs.yml`](./close-stale-prs.yml) calls the shared PR-only stale policy daily at 18:00 UTC: mark after 28 inactive days and close 1 day later. PRs labeled `pr:do-not-merge`, `pr:needs-reviewer` or `pr:waiting-for-review` are excluded, including names renamed with `PR_STATUS_LABELS`; drafts and approved PRs are not. It is synced to the whole [sync cohort](../eng/SYNC.md#sync-cohort) and replaces the existing same-path workflows in `docs` and `samples` on their default branch, `edge`. See [Stale Pull Requests](../eng/SYNC.md#stale-pull-requests).

## Dependency review

[`dependency-review.yml`](./dependency-review.yml) is synced to the whole [sync cohort](../eng/SYNC.md#sync-cohort). By policy, the shared workflow skips with a visible notice only when the repository is private and the dependency graph compare API returns a non-rate-limit HTTP 403. Public-repository 403s, rate limits and other failures remain fatal. A private-repository skip does not prove that the feature is unsupported; owners should verify availability and token permissions. See [Prerequisites and Caveats](../eng/SYNC.md#prerequisites-and-caveats).

## Spellcheck

[`spellcheck.yml`](./spellcheck.yml) syncs to `.github/workflows/spellcheck.yaml` for the whole cohort with the common cspell config. It runs on `pull_request`, `merge_group` and manual dispatch and reports `spellcheck / Spellcheck`, so a repository can require it in a merge queue. Sticky PR comments run only on `pull_request`; summaries and failures apply to every event, and merge-group runs are never cancelled. An empty `.cspellignore` seed uses `replace: false`; repositories own their word lists afterwards. Merge independent dictionary-only PRs before the central change, which automatically triggers Sync. Workflow-cutover consumers require central first; if their dictionaries land after sync PR generation, regenerate Sync afterwards so it sees the existing files, preserving real words when resolving seed conflicts. See [Rollout](../eng/SYNC.md#rollout). All synced Markdown/YAML must pass with an empty word list; template-only identifiers are handled centrally, not added to consumers' dictionaries.

## PR status labels

[`pr-status-labels.yml`](./pr-status-labels.yml), [`pr-review-signal.yml`](./pr-review-signal.yml), and [`labels.yml`](./labels.yml) work together to apply pull request lifecycle labels and keep their definitions in sync. `labels.yml` applies the repository's `.github/labels.yml`, which is managed centrally in [`sync-templates/.github/labels.yml.njk`](../sync-templates/.github/labels.yml.njk) and the `repo_labels` variable in [`.github/sync.yml`](../.github/sync.yml); don't edit the synced file in the target repository. See the [PR Status Labels documentation](../.github/actions/pr-status-labels/README.md) for the handoff rules, configuration, opt-in steps, hold check, label catalog, limitations, and trust model.

## Dependabot failures

[`dependabot-failures.yml`](./dependabot-failures.yml) runs daily and keeps one open `test-failure` issue listing the Dependabot updates whose latest run failed, with links to the runs and the error types from their logs. A failed Dependabot update opens no pull request, so without this the failure goes unnoticed. See the [Dependabot Failures documentation](../.github/actions/dependabot-failures/README.md) for how the issue is kept up to date, configuration, and testing.

## Lockfile registry policy

[`lockfile-registry-policy.yml`](./lockfile-registry-policy.yml) checks tracked lockfiles and package-source configuration across npm, Yarn, pnpm, Python, .NET, and other package ecosystems. The reusable workflow defaults to blocking `*.pkgs.visualstudio.com` and `pkgs.dev.azure.com`; target repositories can replace the list using the `LOCKFILE_BLOCKED_REGISTRIES` Actions variable without editing the synced caller. The existing Sync workflow distributes the caller to the whole [sync cohort](../eng/SYNC.md#sync-cohort) through [`.github/sync.yml`](../.github/sync.yml). See the [Lockfile Registry Policy documentation](../.github/actions/lockfile-registry-policy/README.md) for wildcard semantics, coverage, limitations, and rollout prerequisites.
