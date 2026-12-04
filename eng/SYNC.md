# Repository Files Sync

This document describes the centralized file synchronization used across the `radius-project` organization to maintain consistency and governance standards across all repositories.

## Table of Contents

- [Table of Contents](#table-of-contents)
- [Overview](#overview)
  - [Key Benefits](#key-benefits)
- [Architecture](#architecture)
- [Directory Structure](#directory-structure)
- [How Sync Works](#how-sync-works)
  - [Trigger Conditions](#trigger-conditions)
  - [Sync Process](#sync-process)
  - [Authentication](#authentication)
- [Configuration Files](#configuration-files)
  - [`.github/sync.yml` - Sync Configuration](#githubsyncyml---sync-configuration)
- [Sync Baseline](#sync-baseline)
  - [Sync Cohort](#sync-cohort)
  - [Baseline Files](#baseline-files)
  - [Exceptions](#exceptions)
  - [Prerequisites and Caveats](#prerequisites-and-caveats)
  - [Rollout](#rollout)
- [Sync Templates](#sync-templates)
  - [Dependency Configuration](#dependency-configuration)
  - [Repository-Specific Lint Configuration](#repository-specific-lint-configuration)
  - [Copilot Instructions and Skills](#copilot-instructions-and-skills)
- [Workflow Templates](#workflow-templates)
  - [1. GitHub Workflow Templates (UI)](#1-github-workflow-templates-ui)
  - [2. Synced Workflows](#2-synced-workflows)
  - [Example Templates](#example-templates)
  - [Conventional PR Titles](#conventional-pr-titles)
- [Reusable Workflows](#reusable-workflows)
  - [Naming Convention: `__` Prefix](#naming-convention-__-prefix)
  - [Examples](#examples)
  - [Workflow Relationship Diagram](#workflow-relationship-diagram)
  - [Usage Pattern](#usage-pattern)
  - [PR Author Assignment](#pr-author-assignment)
  - [Stale Pull Requests](#stale-pull-requests)
  - [PR Status Labels](#pr-status-labels)
  - [Labels](#labels)
  - [Release Backports](#release-backports)
  - [Dependabot Auto-Merge](#dependabot-auto-merge)
  - [Lockfile Registry Policy](#lockfile-registry-policy)
- [Adding New Files to Sync](#adding-new-files-to-sync)
  - [Step 1: Add the Source File](#step-1-add-the-source-file)
  - [Step 2: Update Sync Configuration](#step-2-update-sync-configuration)
  - [Step 3: Commit and Push](#step-3-commit-and-push)
- [Target Repositories](#target-repositories)
- [Troubleshooting](#troubleshooting)
  - [Sync Not Triggering](#sync-not-triggering)
  - [PRs Not Created](#prs-not-created)
  - [File Not Appearing in Target Repo](#file-not-appearing-in-target-repo)
  - [Merge Conflicts](#merge-conflicts)
- [References](#references)

---

## Overview

The `.github` repository serves as the **Single Source of Truth** (SSoT) for organization-wide configurations, templates, and policies. It uses an automated synchronization to distribute common files (such as licenses, linter configs, workflows, etc) to all repositories in the `radius-project` organization.

### Key Benefits

- 🔄 **Consistency**: Ensures all repositories follow the same standards
- 🛡️ **Governance**: Centralized control over critical files like LICENSE
- ⚡ **Automation**: Changes automatically propagate via Pull Requests
- 📝 **Audit Trail**: All changes are tracked through Git history and PRs

---

## Architecture

```mermaid
flowchart TB
    subgraph central[".github Repository - Central Configuration Hub"]
        subgraph sources["Source Directories"]
            sync_templates["sync-templates/<br/>(static files)"]
            workflow_templates["workflow-templates/<br/>(workflow files)"]
        end

        sync_config[".github/sync.yml<br/>Sync Configuration"]
        sync_workflow[".github/workflows/sync.yml<br/>Sync Workflow"]

        sync_templates --> sync_config
        workflow_templates --> sync_config
        sync_config --> sync_workflow
    end

    sync_workflow -->|"Triggered on push to main<br/>(when sync-related files change)"| sync_action

    sync_action["raven-actions/repo-files-sync<br/>Creates PRs in target repositories"]

    sync_action --> repo_a["org/repo-a"]
    sync_action --> repo_b["org/repo-b"]
    sync_action --> repo_c["org/repo-c"]
    sync_action --> repo_n["... (N repos)"]
```

---

## Directory Structure

```text
.github/
├── .github/                             # GitHub-specific configurations for THIS repo
│   ├── sync.yml                         # ⚙️ SYNC CONFIGURATION FILE
│   ├── actions/                         # Shared actions used by reusable workflows
│   └── workflows/
│       ├── sync.yml                     # ⚙️ SYNC WORKFLOW
│       └── __<workflow-name>.yml        # Reusable workflows (prefixed with __)
│
├── sync-templates/                      # 📁 Static files and nunjucks templates to sync
│   ├── <static-file>                    # Files synced as-is (no transformation)
│   └── <template-file>.njk              # Nunjucks templates (rendered before sync)
│
├── workflow-templates/                  # 📁 GitHub Actions workflow templates
│   ├── README.md                        # Documentation for workflow templates
│   ├── <template-name>.yml              # Workflow template file
│   └── <template-name>.properties.json  # Template metadata
│
└── eng/                                 # 📁 Engineering documentation
    └── SYNC.md                          # This file
```

---

## How Sync Works

### Trigger Conditions

The sync workflow (`.github/workflows/sync.yml`) is triggered when:

1. Code is pushed to the `main` branch
1. **AND** changes are made to any of these paths:
   - `.github/workflows/sync.yml` (the workflow itself)
   - `.github/sync.yml` (sync configuration)
   - `sync-templates/**` (any file in sync-templates)
   - `workflow-templates/*.yaml` or `workflow-templates/*.yml`

### Sync Process

1. **Checkout**: The workflow checks out the `.github` repository
1. **Authentication**: Obtains a GitHub App token with permissions for:
   - `metadata: read`
   - `contents: write`
   - `pull-requests: write`
   - `workflows: write`
1. **Bot Identity**: Retrieves bot details for commit attribution
1. **File Sync**: Uses [raven-actions/repo-files-sync](https://github.com/raven-actions/repo-files-sync) to:
   - Read the sync configuration from `.github/sync.yml`
   - Create branches (prefixed with `repo-sync`) in target repos
   - Copy files from source to destination paths
   - Open Pull Requests with commit messages prefixed with `chore:`

### Authentication

The sync uses a **GitHub App** for authentication (configured via secrets):

- `FILES_SYNC_BOT_APP_ID`: The GitHub App ID
- `FILES_SYNC_BOT_PRIVATE_KEY`: The GitHub App private key

This approach provides:

- Fine-grained permissions
- Better audit trails
- No dependency on personal access tokens

---

## Configuration Files

### `.github/sync.yml` - Sync Configuration

This is the heart of the sync. It defines:

- **Target repositories** (in the `repos` section)
- **File mappings** (source → destination)

```yaml
group:
  - repos: &all_sync_repos |   # The sync cohort, defined once
      radius-project/.github
      radius-project/repo-a
      # ... more repos
    files:
      - source: workflow-templates/<template-name>.yml
        dest: .github/workflows/<template-name>.yml

  - repos: *all_sync_repos     # Reuse the cohort in another group
    files:
      - source: sync-templates/<file>
        dest: <file>
```

**Key Features:**

- Uses [nunjucks templating](https://mozilla.github.io/nunjucks/templating.html) for advanced configurations
- Supports branch specification with `@branch` syntax; the cohort lists repositories without it so sync PRs target each default branch
- Supports directory patterns and exclusions

---

## Sync Baseline

This repository is the single source of truth for the shared files of every repository in the [sync cohort](#sync-cohort). Change a synced file here, not in the target repository; the next sync overwrites downstream edits.

### Sync Cohort

The cohort is every non-archived `radius-project` repository whose `sync` custom property is `true`. The pinned `raven-actions/repo-files-sync` release accepts only explicit repository lists, not a custom-property selector, so the first group in [`.github/sync.yml`](../.github/sync.yml) defines the list once as the YAML anchor `all_sync_repos`. Groups that apply to the whole cohort reuse it with `repos: *all_sync_repos`. Repositories are listed without `@branch`, so sync PRs target each default branch: `edge` for `docs` and `samples`, `main` elsewhere.

The cohort has 17 repositories: `.github`, `ai-extensions`, `bicep-types-aws`, `blog`, `community`, `dashboard`, `deployment-engine`, `docs`, `internal-issues`, `lab`, `on-call`, `recipes`, `resource-types-contrib`, `roadmap`, `samples`, `website` and `wellknown`. When a repository's `sync` property or archive state changes, regenerate the list, update the anchor and its `repo_ecosystems` entry, and review that repository's narrower groups and automation prerequisites before merging its downstream sync PR:

```bash
gh api --paginate orgs/radius-project/repos \
  --jq '.[] | select((.archived | not) and .custom_properties.sync == "true") | .full_name' | sort
```

`radius`, `terraform-private-modules` and `resource-types-verification` have `sync=false`, and `skills` is archived. Their existing mappings are kept in a separate section of `sync.yml`; do not add repositories there. Shared files they already receive, such as `.editorconfig` and `.gitattributes`, follow the central source. `radius` also receives the shared [Copilot instructions and skills](#copilot-instructions-and-skills) through its own group.

### Baseline Files

| Scope | Repositories | Files |
| --- | --- | --- |
| Baseline | Whole cohort | Workflows `pr-title.yml`, `pr-author.yml`, `dependabot-manager.yml`, `dependabot-failures.yml`, `issue-metrics.yml`, `lockfile-registry-policy.yml`, `dependency-review.yml` and `close-stale-prs.yml`; `.github/pull_request_template.md`; `.gitattributes` and `.editorconfig`; `.markdownlint.yml`, `.markdownlint-cli2.yaml`, `.prettierrc.yml`, `.shellcheckrc` and `.yamllint.yml` linters; `.github/dependabot.yml`; `github-workflows` and `markdown` Copilot instructions; `conventional-commit` and `markdown-lint` skills |
| License and code owners | Cohort except `internal-issues` and `on-call` | `LICENSE` and `CODEOWNERS` |
| PR status labels | Cohort except `wellknown` | `pr-status-labels.yml`, `pr-review-signal.yml` and `labels.yml` workflows and the rendered `.github/labels.yml` |
| Opt-in | Listed per group | Release backports and spellcheck |

The eight baseline workflows use one directory mapping from `workflow-templates/` to `.github/workflows/` with an explicit filename `include` list and `deleteOrphaned: false`. Template UI JSON, README files and opt-in workflows are not copied; repository-owned destination workflows are not deleted. The Dependabot configuration uses one file mapping with `repos: *all_sync_repos` and repository-keyed ecosystem data. The separate legacy `radius` mapping stays unchanged.

`.editorconfig` and `.gitattributes` are one superset for every repository; a language section applies only where matching files exist. They include the C# and .NET sections from `deployment-engine`, whose `dotnet format --verify-no-changes` check passes with the merged files, plus CRLF line endings for `*.sln` and `wellknown`'s `*.winfile`.

Each `.github/dependabot.yml` declares only the ecosystems and manifest directories present in that repository; see [Dependency Configuration](#dependency-configuration). Release, content-publishing, deployment and validation workflows (for example Hugo publishing and Bicep validation) stay repository-owned because they differ per repository.

### Exceptions

| Repository | Not synced | Reason |
| --- | --- | --- |
| `internal-issues` | `LICENSE`, `CODEOWNERS` | Private and confidential, with no license and no `maintainers-`/`approvers-` teams. |
| `on-call` | `LICENSE`, `CODEOWNERS` | Private, with no license and no `maintainers-`/`approvers-` teams. Its custom digest workflow stays local. |
| `wellknown` | `.cspell.yml`, PR status labels | Its cspell patterns and exclusions differ in behavior; see [Repository-Specific Lint Configuration](#repository-specific-lint-configuration). Its own labels workflow deletes unlisted labels. |

### Prerequisites and Caveats

- **PR titles.** `Check PR title` reports on every cohort PR and merge group. Only `wellknown`'s ruleset requires it; elsewhere it flags non-Conventional titles without blocking merges. Making it required is a separate ruleset decision.
- **Dependabot manager.** Cohort-wide enrollment is an explicitly approved proposal, not proof of credential readiness. **Do not merge the downstream sync PRs for `internal-issues` or `on-call` until an administrator verifies the App installation, requested grants and visibility of `DEPENDABOT_MANAGER_BOT_CLIENT_ID` / `DEPENDABOT_MANAGER_BOT_PRIVATE_KEY` in the Dependabot secret scope, using the same App and private key as the central Actions credentials.** Actions-secret visibility alone does not establish Dependabot-secret visibility; the latter's organization API returned HTTP 403 during this review. No secret values were read. Every manager consumer needs the [required permissions](../.github/actions/dependabot-merge/README.md#prerequisites); other new consumers need the same verification before activation.
- **Merge policy.** Eligible non-major updates, including security updates, are approved and have per-PR auto-merge enabled, or are handed to the scheduler in enrolled queue repositories. Scheduler enrollment is separate from sync enrollment, through `DEPENDABOT_MERGE_REPOSITORIES`. Repository owners must accept the current required-check coverage before activating the manager: `on-call` has none and `internal-issues` requires only DCO. In `wellknown`, PRs changed by its lint auto-fix need manual queue admission and merge; see [Wellknown cutover](../.github/actions/dependabot-merge/README.md#wellknown-cutover).
- **Dependency review.** [`__dependency-review.yml`](../.github/workflows/__dependency-review.yml) first calls the dependency graph compare API for the PR. By explicit policy, it skips with a visible notice and job summary only when the repository is private and the API returns HTTP 403 without a rate-limit signal. Public-repository 403s, other HTTP errors and transport failures fail the job. Rate limits remain fatal, including HTTP 403 responses identified by their message, a `Retry-After` header or `X-RateLimit-Remaining: 0`. A private-repository 403 may also indicate a permission problem: the notice is a policy skip, not proof that dependency review is unsupported. Successful responses proceed to the existing review, which still fails on findings. A read-only probe of private `deployment-engine` returned a generic `Forbidden`; it keeps the same shared caller without a repository list or exception. The Actions job-token response has not been verified. `internal-issues` and `on-call` support dependency review.
- **Code owners.** `wellknown`'s `CODEOWNERS` is rendered from the shared template, with its nine on-call paths listed under `oncall_paths`. The template also makes on-call a co-owner of dependency manifests, `.github/*.yml` files and workflows there. `/.github/config/s` is kept verbatim even though it matches no path; the directory is `.github/configs/`. Its `LICENSE` changes from the unfilled Apache 2.0 placeholder to the shared copyright text.
- **Scheduled runs.** `pr-status-labels.yml` reconciles every 15 minutes. On the private `deployment-engine`, `internal-issues` and `on-call` each short run bills at least one Actions minute, about 2,900 minutes a month per repository. `issue-metrics.yml` uses read-only issues/PR permissions to write weekly and monthly job summaries and upload `issue_metrics.md` artifacts retained for 30 days; it does not create report issues. Searches and artifacts stay in the calling repository, including confidential `internal-issues`. `dependabot-failures.yml` uses the repository job token to keep one `test-failure` issue open while updates fail; all current cohort repositories have Issues enabled.
- **`pull_request_target`.** `pr-author.yml` and `pr-status-labels.yml` run only trusted code from this repository; each repository's Actions policy must allow `pull_request_target`.

### Rollout

1. Merge the central change first; synced callers reference reusable workflows at `@main`.
2. The Sync workflow opens one pull request per repository; it does not merge them or provision credentials. Review each against the [prerequisites](#prerequisites-and-caveats). Keep `internal-issues` and `on-call` sync PRs unmerged until an administrator confirms the manager credentials and grants; owner review must also accept their check coverage and scheduled-run cost. Required checks and rulesets are unchanged.
3. For `wellknown`, merge [radius-project/wellknown#188](https://github.com/radius-project/wellknown/pull/188) before its sync pull request. It replaces the local assignee workflow, embedded Dependabot manager and embedded dependency review job atomically with the standard callers. It also adopts the shared formatter and lint configurations, `LICENSE` and `CODEOWNERS` byte-for-byte with the resulting reformatting, adds narrow pinact exceptions for the `@main` callers and keeps `stale` and `test-failure` in its delete-unlisted-label catalog. Never merge a sync-only caller addition first, or two handlers run.
4. `radius` and `ai-extensions` replace their `radius-conventional-commit` and `radius-markdown-lint` skills with the shared `conventional-commit` and `markdown-lint` skills in their own PRs, adopting the published bytes and repointing references. Merge those before their sync PRs so neither repository carries two copies of a skill.

---

## Sync Templates

The `sync-templates/` directory contains files that are synchronized **as-is** to target repositories. These are static files that should be identical across all repositories in the organization.

**Common use cases:**

- License files (e.g., `LICENSE`)
- Editor configuration files (e.g., `.editorconfig`)
- Git configuration files (e.g., `.gitattributes`)
- Code of conduct, contributing guidelines
- Any other file that should be standardized across repositories

Files placed in this directory are copied directly to the destination path specified in the sync configuration, without any transformation or templating.

### Dependency Configuration

Dependabot configuration is rendered from [`sync-templates/.github/dependabot.yml.njk`](../sync-templates/.github/dependabot.yml.njk). One cohort mapping reuses `*all_sync_repos`; declare applicable ecosystems and manifest directories under its `template.repo_ecosystems`, keyed by repository name, not in downstream copies. Every cohort member must have a nonempty entry. Actions-only entries reuse a YAML anchor. The template selects that repository's entry using `repo.name`; explicit legacy mappings still accept the original `template.ecosystems` list. The template supplies the existing weekly schedule, cooldown, labels, grouping and commit prefixes.

Every cohort repository has a `.github/dependabot.yml`. `roadmap`, `on-call`, `internal-issues`, `community` and `recipes` use the Actions-only configuration. `lab` additionally covers its nested Python requirements, three npm packages, five Dockerfiles and four Terraform recipe directories, and `docs` covers the pip requirements in `/.github/scripts`. The baseline [Dependabot manager](#dependabot-auto-merge) must not be activated before its [credential prerequisites](#prerequisites-and-caveats) are verified. Repository owners can opt in further manifests, such as floating-tag Dockerfiles or example and fixture manifests, by adding them here.

### Repository-Specific Lint Configuration

`wellknown` adopts the shared `.markdownlint-cli2.yaml`, whose ignores are a superset of its own, and the shared `.prettierrc.yml`, moving from a print width of 120 and single quotes to the shared 80 and double quotes; it reformats in the same consumer change. Its `.cspell.yml` patterns and exclusions remain local because replacing them would change spellcheck behavior. The `Check Lint` and `Check Terraform` jobs and unique lint auto-fix remain repository-owned. Its local author assignment, embedded Dependabot manager and embedded dependency review job are replaced atomically by the standard callers, as described under [PR Author Assignment](#pr-author-assignment), [Dependabot Auto-Merge](#dependabot-auto-merge) and [Rollout](#rollout).

### Copilot Instructions and Skills

The baseline syncs repository-agnostic Copilot customizations to every cohort repository and to `radius`:

| Source | Destination | Purpose |
| --- | --- | --- |
| [`github-workflows.instructions.md`](../sync-templates/.github/instructions/github-workflows.instructions.md) | `.github/instructions/github-workflows.instructions.md` | Workflow design, fork safety, naming and security conventions, consistent with the shared callers, SHA pinning and the direct `Check PR title` job |
| [`markdown.instructions.md`](../sync-templates/.github/instructions/markdown.instructions.md) | `.github/instructions/markdown.instructions.md` | Markdown conventions not enforced by the linters |
| [`conventional-commit`](../sync-templates/.github/skills/conventional-commit/SKILL.md) | `.github/skills/conventional-commit/SKILL.md` | Conventional Commit PR titles and commit subjects, using the types allowed by the synced `pr-title.yml` |
| [`markdown-lint`](../sync-templates/.github/skills/markdown-lint/SKILL.md) | `.github/skills/markdown-lint/SKILL.md` | Markdown checks and fixes through the repository's entry point, with an `npx markdownlint-cli2` fallback |

The Markdown instructions and skill use the repository's own Markdown lint entry point in this order: a `package.json` script, a Taskfile task, a Makefile target, then `npx markdownlint-cli2 --config .github/linters/.markdownlint-cli2.yaml`. Repository-specific instructions and skills stay local under other names. `shell.instructions.md` remains synced only to `radius`.

---

## Workflow Templates

Files in `workflow-templates/` serve **two purposes**:

### 1. GitHub Workflow Templates (UI)

When developers create new workflows in any organization repository, they see these templates in the GitHub Actions UI. Each template requires:

- `<template-name>.yml` - The workflow file
- `<template-name>.properties.json` - Metadata (name, description, icon, categories)

**Example properties file:**

```json
{
  "name": "Example Workflow",
  "description": "Description of what this workflow does.",
  "iconName": "icon-name",
  "categories": ["category-1", "category-2"],
  "filePatterns": []
}
```

### 2. Synced Workflows

The same workflow files are synced to repositories via the sync, ensuring all repos have the workflow automatically.

### Example Templates

| Template                | Description                               |
|-------------------------|-------------------------------------------|
| `dependency-review.yml` | Scans PR dependencies for vulnerabilities |
| `lint.yml`              | Runs linting checks on code changes       |
| `ci.yml`                | Continuous integration workflow           |

### Conventional PR Titles

[`pr-title.yml`](../workflow-templates/pr-title.yml) owns the generic Conventional Commit title check. It is part of the [baseline](#baseline-files) for the whole cohort, at `.github/workflows/pr-title.yml`. Only `wellknown`'s ruleset requires it; adding it elsewhere does not change rulesets or add a mandatory gate.

Unlike the usual thin callers, this template keeps a direct job named **`Check PR title`**. Wrapping it in a reusable workflow would change that required check context. It preserves validation on `opened`, `reopened`, `synchronize` and `edited`, the pinned semantic-title action and WIP handling. WIP handling runs only for same-repository PRs, because fork PRs get a read-only token that cannot post its status; fork titles are still validated. On `merge_group`, the job still runs but skips PR title validation, preserving the existing successful merge-queue check. It never checks out or executes PR code.

Merge the central change first, then review the normal Sync PRs; do not create a second title workflow or edit a downstream copy.

---

## Reusable Workflows

### Naming Convention: `__` Prefix

Files in `.github/workflows/` that are intended to be **reusable workflows** (callable by other repositories) **MUST** be prefixed with double underscores (`__`).

**Why this convention?**

- 🔍 **Visual Distinction**: Easily identify which workflows are reusable vs. internal
- 📂 **Sorting**: `__` prefixed files appear at the top of directory listings
- 🔒 **Safety**: Prevents accidental modification of shared workflows
- 📖 **Documentation**: Self-documenting naming convention

**Naming pattern:** `__<workflow-name>.yml`

### Examples

| Workflow                  | Description                                   |
|---------------------------|-----------------------------------------------|
| `__dependency-review.yml` | Runs dependency scanning with standard config |
| `__lint.yml`              | Shared linting workflow                       |
| `__build.yml`             | Shared build workflow                         |
| `__pr-author.yml`         | Assigns unassigned human PRs to their author  |
| `__pr-status-labels.yml`  | Applies PR lifecycle labels                   |
| `__pr-holds.yml`          | Fails when a PR carries a manual hold label   |
| `__labels.yml`            | Applies a repository's synced labels file     |

### Workflow Relationship Diagram

```mermaid
flowchart LR
    subgraph central[".github Repository"]
        reusable["__example-workflow.yml<br/>(Reusable Workflow)"]
        template["workflow-templates/<br/>example-workflow.yml<br/>(Template - calls reusable)"]
    end

    subgraph target["Target Repository"]
        synced[".github/workflows/<br/>example-workflow.yml<br/>(Synced from template)"]
    end

    template -->|"Synced via<br/>repo-file-sync-action"| synced
    synced -->|"uses: org/.github/...<br/>__example-workflow.yml@main"| reusable
```

### Usage Pattern

Target repositories call reusable workflows instead of duplicating logic:

```yaml
# In target repository (synced from workflow-templates/)
jobs:
  example-job:
    uses: radius-project/.github/.github/workflows/__example-workflow.yml@main
    permissions:
      contents: read
      pull-requests: write
```

### PR Author Assignment

PR author assignment is maintained in [the reusable master workflow](../.github/workflows/__pr-author.yml) and exposed through [a thin caller template](../workflow-templates/pr-author.yml). Its matching `pr-author.properties.json` metadata makes the template discoverable in the organization's GitHub Actions UI.

On `opened` and `reopened`, the workflow assigns a human author only when the live PR is open and has no assignees. Bot-authored, closed, and already-assigned PRs are skipped. Existing assignees are never replaced. API errors and ignored assignment requests fail the run instead of silently succeeding.

The caller uses `pull_request_target` to support fork PRs. This automation is **metadata-only**: never add PR checkout, PR code execution, or untrusted PR artifacts. The caller and master grant only `pull-requests: write`, and no custom secrets are required. The externally sourced action is pinned to a full commit SHA.

The caller is part of the [baseline](#baseline-files) for the whole cohort, at `.github/workflows/pr-author.yml`, and is kept for the existing `radius` mapping. Existing open PRs are not backfilled; the workflow handles new or reopened PRs after its sync PR merges. `wellknown` replaces its local assignee workflow, which skipped fork PRs, in the same change that adds this caller; fork PRs are then assigned too. See [Rollout](#rollout).

The caller follows the existing organization convention of referencing `__pr-author.yml@main`, so shared logic updates reach every repository without copying the implementation.

### Stale Pull Requests

[`__close-stale-prs.yml`](../.github/workflows/__close-stale-prs.yml) owns the PR-only stale policy previously shared by `docs` and `samples`. The [`close-stale-prs.yml` caller](../workflow-templates/close-stale-prs.yml) is part of the [baseline](#baseline-files) for the whole cohort, at `.github/workflows/close-stale-prs.yml`; in `docs` and `samples` it replaces the existing file on their default branch, **`edge`**, avoiding a second scheduled workflow.

The schedule remains daily at 18:00 UTC. The pinned action, Ubuntu runner, five-minute timeout, stale message and `stale` label are unchanged: mark PRs after 90 inactive days, close them after another 7 days, and never mark or close issues. PRs labeled `pr:do-not-merge` or `pr:needs-author-response` are exempt, so a hold or an open question to the author never expires automatically. Dependabot PRs follow the same rules; their rebases and pushes reset inactivity, and when one is closed, Dependabot skips that version and opens a new PR for a later release. Only `pull-requests: write` is granted. The shared labels workflow never deletes unlisted labels, so the `stale` label it creates persists; `wellknown`, whose labels workflow does delete them, lists `stale` explicitly. Merge the reusable implementation into central `main` before merging the downstream Sync PRs; no manual dispatch or settings change is needed.

### PR Status Labels

PR lifecycle labeling is maintained in [the PR Status Labels action](../.github/actions/pr-status-labels/README.md) and [its reusable workflow](../.github/workflows/__pr-status-labels.yml), which loads the action from the same commit with the `$/` self-repository syntax. Three thin caller templates are synced together: [`pr-status-labels.yml`](../workflow-templates/pr-status-labels.yml), the read-only [`pr-review-signal.yml`](../workflow-templates/pr-review-signal.yml) relay, and [`labels.yml`](../workflow-templates/labels.yml), which applies the repository's centrally managed `.github/labels.yml` (see [Labels](#labels)).

The dedicated PR status labels group in `.github/sync.yml` enrolls **every cohort repository except `wellknown`**, plus the existing `radius` mapping. `wellknown` keeps its own labels workflow, which deletes labels its file does not list. Add a repository to that group only after its own lifecycle-label workflows are removed, so only one writer updates its labels. See [Opting a repository in](../.github/actions/pr-status-labels/README.md#opting-a-repository-in).

`docs` and `samples` are synced to `edge`, their default branch.

The release-impact check (`PR Required Labels`) is Radius-only and is not part of this group.

### Labels

Label definitions are managed only in this repository and synced to `.github/labels.yml` in every repository of the PR status labels group:

- [`sync-templates/.github/labels.yml.njk`](../sync-templates/.github/labels.yml.njk) defines the shared labels, currently the PR lifecycle and manual hold labels.
- The `repo_labels` template variable of that group in `.github/sync.yml` adds repository-specific labels, keyed by repository name. The template header documents the label options. List a newly enrolled repository's existing `pr:` labels there unchanged so the sync does not alter them.

Repositories must not edit their synced `.github/labels.yml`; change the template or `repo_labels` instead, and the Sync workflow opens a pull request with the rendered file. When that pull request merges, the synced `Labels` workflow applies the file with `skip-delete`, so labels the file does not list are preserved. The workflow also reverts manual edits to the labels the file defines. Renaming lifecycle labels through the `PR_STATUS_LABELS` variable needs matching definitions in `repo_labels`, each with `from_name` set to the old name. See [Label catalog](../.github/actions/pr-status-labels/README.md#label-catalog).

### Release Backports

[`__release-backport.yml`](../.github/workflows/__release-backport.yml) and the [Release Backport action](../.github/actions/release-backport/action.yml) maintain the shared implementation. The reusable workflow loads the action with `$/`, keeping its scripts at the same commit as the workflow. Only the native [`release-backport.yml` caller](../workflow-templates/release-backport.yml) is synced to `.github/workflows/release-backport.yaml` in **`radius`, `bicep-types-aws`, `dashboard`, and `recipes`**.

These repositories develop on `main`, squash-merge source PRs, and selectively backport to existing `release/X.Y` branches. This does not enroll docs or samples: both develop on `edge`, their default branch, and backport selected fixes to `vX.Y` with separate pull requests. This shared backport automation covers only `main` to `release/X.Y`. A repository using this backport model can be enrolled by adding it to the dedicated sync group; do not change the generic caller per repository.

Apply `backport release/X.Y` to a PR merged into that repository's `main`. Labels may also be applied before merge. The workflow selects pending sources in main's first-parent merge order and opens one backport PR per channel at a time. Rebase-merge the reviewed backport to preserve its source title and exact cherry-pick trailer; the release-branch push starts the next queued item. Already-included source commits and verified merged backports are skipped. No branch is created, no backport is merged automatically, and closing a backport without resolving its existing automation branch requires manual reconciliation.

To reconcile an existing queue from the Actions UI, run `release-backport` on `main` with `channel` in `X.Y` format. For example:

```bash
gh workflow run release-backport.yaml --repo radius-project/recipes --ref main -f channel=0.62
```

This processes the same labeled queue; it does not select unmerged PRs or infer which fixes belong in a release. Ordinary successful backports are ready for review. A conflicting backport remains a draft containing only a handoff document on the unchanged release base, not a provisional source snapshot. Follow its exact recovery commands before marking it ready.

Each caller must have access to `RADIUS_RELEASE_BOT_CLIENT_ID` and `RADIUS_RELEASE_BOT_PRIVATE_KEY`, either as repository secrets or approved organization secrets. The App needs Contents, Workflows, Issues, and Pull requests write access on each enrolled repository; its token is scoped to that repository only. GitHub's job token needs only Contents, Issues, and Pull requests read. The workflow checks out trusted `main`, never a PR head, and executes the centrally maintained action. Backports retain the existing Radius source-author and DCO contract rather than replacing the author with the App for cryptographic signing.

Merge this shared implementation first, then review the normal Sync PRs in the four repositories. Create each supported channel's `backport release/X.Y` label if absent and allow rebase merges on `release/*`. Existing release branches also need the thin caller before their push events can advance the queue: label the merged caller-sync PR for those channels and merge its generated backports, or reconcile the channel manually from `main` until that bootstrap completes. New release branches inherit the caller; do not add permanent version-specific sync mappings. Retain Radius's required release-branch provenance check and all normal review rules.

All backport implementation and behavior tests live only in [the shared action directory](../.github/actions/release-backport/). No helper scripts or helper tests are synced to consumer repositories. The action's `select` and `prepare` operations support the reusable backport workflow; its read-only `collect` operation supplies live backport records for release preparation and validation.

Radius calls `radius-project/.github/.github/actions/release-backport@main` directly with `operation: collect`, `channel`, and `output-file`; preparation may also pass comma-separated `explicit-prs` and its App token through `github-token`. The caller checks out trusted main history first. The action writes the same JSON record array used by the shared backport workflow. Radius's own plan validator consumes that file with `--backports-file` and still compares it with the approved plan; it does not contain a second collection implementation or download standalone helper scripts.

Run `node --test .github/actions/*/*.test.mjs` in this repository with Node.js, Bash, Git, and jq to exercise the queue, collection, and cherry-pick behavior. Existing action CI runs the same command, including the relocated shell fixtures. These are action business-logic checks, not workflow-YAML or caller-render tests.

### Dependabot Auto-Merge

[`__dependabot-manager.yml`](../.github/workflows/__dependabot-manager.yml) approves allowed Dependabot updates in repositories that sync the [`dependabot-manager.yml` caller](../workflow-templates/dependabot-manager.yml), which is part of the [baseline](#baseline-files) for the whole cohort by explicit enrollment decision. This does not certify App or secret readiness: follow the [pre-merge prerequisite](#prerequisites-and-caveats), especially for the newly enrolled `internal-issues` and `on-call`. The App's approval cannot satisfy a code-owner requirement.

The manager records which Dependabot head is eligible. The scheduled [`dependabot-merger.yml`](../.github/workflows/dependabot-merger.yml), which is not synced, checks the active rules of each enrolled default branch. With no queue rule it keeps the direct, head-pinned review-bypass merge. On a required queue it never merges directly or updates the PR branch. Scheduled queue admission is enabled for `radius-project/radius` and `radius-project/wellknown`: after genuine required approval and passing head checks, the merger submits at most one eligible head per repository per run. GitHub's required merge-group checks gate the eventual merge. Other enrolled queue repositories wait for maintainers; per-PR auto-merge is not armed in enrolled queue repositories.

The repositories are listed in the organization Actions variable `DEPENDABOT_MERGE_REPOSITORIES`, which both workflows read. While it is empty, the scheduler and marker step are skipped; unenrolled repositories keep their existing per-PR manager behavior. Enrolling a repository needs no caller change. See [Radius configuration](../.github/actions/dependabot-merge/README.md#radius-configuration).

`wellknown` adopts the unchanged common policy, including eligible security updates: no maintainer changes and no major update (including a grouped major). There is no repository-specific policy input or security-update exception. The standard caller syncs to `.github/workflows/dependabot-manager.yml`. Merge central queue routing first; then add that exact caller and remove the embedded manager from `wellknown`'s `pr.yml` in one consumer change, retaining its lint auto-fix. **Do not merge a generated sync-only manager-addition PR before removing the embedded job**, or both managers will run. The App/secret requirements and existing-PR precautions are documented in [Wellknown cutover](../.github/actions/dependabot-merge/README.md#wellknown-cutover).

### Lockfile Registry Policy

[`__lockfile-registry-policy.yml`](../.github/workflows/__lockfile-registry-policy.yml) checks registry references in tracked lockfiles and package-source configuration, using the [shared action](../.github/actions/lockfile-registry-policy/README.md) from the same commit. The defaults block `*.pkgs.visualstudio.com` and `pkgs.dev.azure.com`. Repositories can replace the list using the `LOCKFILE_BLOCKED_REGISTRIES` Actions variable; hostname and HTTP(S) URL patterns support `*` and `?`.

The caller is part of the [baseline](#baseline-files) for the whole cohort, and the existing `radius` and `resource-types-verification` mappings are kept. The existing [Sync workflow](../.github/workflows/sync.yml) distributes [the thin caller](../workflow-templates/lockfile-registry-policy.yml) through its normal pull requests and `repo-sync` branch prefix; no separate sync workflow is needed. Every repository receives it on its default branch.

Merge the shared implementation first, then merge the generated downstream sync PRs to activate checks. The Files Sync App must have access to every listed repository, including private and internal repositories, and permission to update workflow files. See the action documentation for package-manager coverage, override precedence, binary-file behavior, and the limits of checking committed source references without restoring dependencies.

---

## Adding New Files to Sync

### Step 1: Add the Source File

Place the file in the appropriate directory:

- **Static files** (LICENSE, configs) → `sync-templates/`
- **Workflows** → `workflow-templates/`

### Step 2: Update Sync Configuration

Edit `.github/sync.yml` to add the new file mapping:

```yaml
files:
  # Existing files...

  - source: sync-templates/NEW_FILE
    dest: NEW_FILE
```

### Step 3: Commit and Push

Push to `main` branch. The sync workflow will automatically:

1. Detect the change
1. Create PRs in all target repositories

---

## Target Repositories

The sync targets the [sync cohort](#sync-cohort) defined by the `all_sync_repos` anchor in `.github/sync.yml`, plus the kept mappings for repositories outside it. Narrower groups list subsets of the cohort.

| Repository | Branch | Notes |
| --- | --- | --- |
| `radius-project/.github` | main | This repository (self-sync) |
| `radius-project/docs` | **edge** | Default branch; listed without `@branch` |
| `radius-project/samples` | **edge** | Default branch; listed without `@branch` |
| `radius-project/website` | main | Default branch |
| ... | ... | See [Sync Cohort](#sync-cohort) for the full list |

> **Note:** Use `@branch` syntax in `sync.yml` only to target a branch other than the default (e.g., `radius-project/repo@release`). A repository listed both with and without `@branch` gets separate sync PRs.

---

## Troubleshooting

### Sync Not Triggering

1. Verify you pushed to `main` branch
1. Check that changed files match the path filters in `sync.yml`
1. Review Actions tab for workflow runs

### PRs Not Created

1. Check GitHub App permissions
1. Verify secrets `FILES_SYNC_BOT_APP_ID` and `FILES_SYNC_BOT_PRIVATE_KEY` are set
1. Review sync workflow logs for errors

### File Not Appearing in Target Repo

1. Verify file mapping in `.github/sync.yml`
1. Check if the file already exists (sync may skip or require manual merge)
1. Look for open PRs from the sync bot

### Merge Conflicts

The sync action creates PRs, not direct commits. If conflicts occur:

1. Review the PR in the target repository
1. Resolve conflicts manually
1. Merge the PR

---

## References

- [raven-actions/repo-files-sync](https://github.com/raven-actions/repo-files-sync) - The sync action used
- [Creating workflow templates](https://docs.github.com/en/actions/how-tos/reuse-automations/create-workflow-templates) - GitHub docs
- [Reusable workflows](https://docs.github.com/en/actions/using-workflows/reusing-workflows) - GitHub docs
- [GitHub Apps](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/about-creating-github-apps) - Authentication method
