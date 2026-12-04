# Workflow Templates

- [Creating workflow templates for your organization](https://docs.github.com/en/actions/how-tos/reuse-automations/create-workflow-templates)
- [Metadata file requirements](https://docs.github.com/en/actions/reference/workflows-and-actions/reusing-workflow-configurations#metadata-file-requirements)

The [shared baseline](../eng/SYNC.md#baseline-files) syncs eight explicitly allowlisted workflow files from this directory; it does not copy this README, UI metadata or opt-in workflows, and never deletes repository-owned workflows. Cohort-wide Dependabot manager enrollment proposes a reviewable downstream PR, not credential readiness. In particular, `internal-issues` and `on-call` must not merge that PR before an administrator verifies the [App and Dependabot-secret prerequisites](../eng/SYNC.md#prerequisites-and-caveats).

## PR titles

[`pr-title.yml`](./pr-title.yml) validates Conventional Commit PR titles, including title edits, and preserves the existing `Check PR title` required check and merge-queue behavior. It is intentionally a direct-job template rather than a reusable-workflow caller to keep that check name unchanged. It is synced to the whole [sync cohort](../eng/SYNC.md#sync-cohort); only `wellknown`'s ruleset requires the check. See [Conventional PR Titles](../eng/SYNC.md#conventional-pr-titles).

## Stale pull requests

[`close-stale-prs.yml`](./close-stale-prs.yml) calls the shared PR-only stale policy daily at 18:00 UTC: mark after 90 inactive days and close after another 7 days. Issues and PRs labeled `pr:do-not-merge` or `pr:needs-author-response` are excluded. It is synced to the whole [sync cohort](../eng/SYNC.md#sync-cohort) and replaces the existing same-path workflows in `docs` and `samples` on their default branch, `edge`. See [Stale Pull Requests](../eng/SYNC.md#stale-pull-requests).

## Dependency review

[`dependency-review.yml`](./dependency-review.yml) is synced to the whole [sync cohort](../eng/SYNC.md#sync-cohort). By policy, the shared workflow skips with a visible notice only when the repository is private and the dependency graph compare API returns a non-rate-limit HTTP 403. Public-repository 403s, rate limits and other failures remain fatal. A private-repository skip does not prove that the feature is unsupported; owners should verify availability and token permissions. See [Prerequisites and Caveats](../eng/SYNC.md#prerequisites-and-caveats).

## PR status labels

[`pr-status-labels.yml`](./pr-status-labels.yml), [`pr-review-signal.yml`](./pr-review-signal.yml), and [`labels.yml`](./labels.yml) work together to apply pull request lifecycle labels and keep their definitions in sync. `labels.yml` applies the repository's `.github/labels.yml`, which is managed centrally in [`sync-templates/.github/labels.yml.njk`](../sync-templates/.github/labels.yml.njk) and the `repo_labels` variable in [`.github/sync.yml`](../.github/sync.yml); don't edit the synced file in the target repository. See the [PR Status Labels documentation](../.github/actions/pr-status-labels/README.md) for the handoff rules, configuration, opt-in steps, hold check, label catalog, limitations, and trust model.

## Dependabot failures

[`dependabot-failures.yml`](./dependabot-failures.yml) runs daily and keeps one open `test-failure` issue listing the Dependabot updates whose latest run failed, with links to the runs and the error types from their logs. A failed Dependabot update opens no pull request, so without this the failure goes unnoticed. See the [Dependabot Failures documentation](../.github/actions/dependabot-failures/README.md) for how the issue is kept up to date, configuration, and testing.

## Lockfile registry policy

[`lockfile-registry-policy.yml`](./lockfile-registry-policy.yml) checks tracked lockfiles and package-source configuration across npm, Yarn, pnpm, Python, .NET, and other package ecosystems. The reusable workflow defaults to blocking `*.pkgs.visualstudio.com` and `pkgs.dev.azure.com`; target repositories can replace the list using the `LOCKFILE_BLOCKED_REGISTRIES` Actions variable without editing the synced caller. The existing Sync workflow distributes the caller to the [sync cohort](../eng/SYNC.md#sync-cohort) and the other repositories listed in [`.github/sync.yml`](../.github/sync.yml). See the [Lockfile Registry Policy documentation](../.github/actions/lockfile-registry-policy/README.md) for wildcard semantics, coverage, limitations, and rollout prerequisites.
