/*
Copyright 2026 The Radius Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import { createHmac, timingSafeEqual } from "node:crypto";

// Dependabot pull requests cannot satisfy a code-owner review, because a GitHub
// App is never a code owner. Instead, the App is a bypass actor of a ruleset that
// holds only the pull request review rule, and it merges eligible pull requests
// itself. Every other rule (required checks, signatures, linear history) still
// applies to it. Auto-merge and the merge queue ignore ruleset bypass, so the
// merge has to be an explicit API call.
//
// Two modes:
//   mark   Runs in the pull request workflow. Decides whether the head commit is
//          eligible and records that in a comment owned by the App, bound to
//          the exact head SHA.
//   merge  Runs on a schedule. Merges open Dependabot pull requests whose
//          comment still matches their head SHA and that pass the checks again.
//
// Both modes also keep one short comment on a Dependabot pull request that says
// why it is not eligible or is on hold. That comment is only a note for people:
// it has no signature, never matches the marker pattern, and is never read as a
// decision.
//
// The script has no configuration of its own. Everything a caller may want to
// change arrives as an option, and the action maps its inputs to them.

export const BOT_LOGIN = "dependabot[bot]";
export const MARKER_PREFIX = "<!-- dependabot-merge:eligible sha=";
const MARKER_PATTERN =
  /^<!-- dependabot-merge:eligible sha=([0-9a-f]{40}) signature=([0-9a-f]{64}) -->/u;
export const NOTICE_PREFIX = "<!-- dependabot-merge:notice -->";
const NOT_ELIGIBLE = "Not eligible for automatic merge";
const ON_HOLD = "Automatic merge is on hold";
// Dependabot commits are authored by the bot and committed (and signed) by GitHub.
const COMMITTER_LOGINS = new Set([BOT_LOGIN, "web-flow"]);
const MERGE_METHODS = new Set(["squash", "merge", "rebase"]);
// Statuses the merge API answers with when a pull request is not ready: not
// mergeable (405), head moved (409) or a failed precondition (422).
const NOT_READY = new Set([405, 409, 422]);

const isTrue = (value) => value === true || String(value).toLowerCase() === "true";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Splits an input into its non-empty items. Label names may contain spaces, so
// callers choose the separator.
export function parseList(text, separator = /[\s,]+/u) {
  return String(text ?? "")
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseRepositories(text) {
  const names = parseList(text);
  const invalid = names.filter((name) => !/^[\w.-]+\/[\w.-]+$/u.test(name));
  if (invalid.length > 0) {
    throw new Error(`repositories must be owner/repo names, got: ${invalid.join(", ")}`);
  }
  const seen = new Set();
  return names.filter((name) => {
    const key = name.toLowerCase();
    return seen.has(key) ? false : seen.add(key);
  });
}

export function isListed(repositories, fullName) {
  return repositories.some((r) => r.toLowerCase() === String(fullName).toLowerCase());
}

export function parseMergeMethod(value) {
  const method = String(value || "squash").toLowerCase();
  if (!MERGE_METHODS.has(method)) {
    throw new Error(`merge-method must be one of ${[...MERGE_METHODS].join(", ")}, got "${value}"`);
  }
  return method;
}

function markerSignature(sha, { owner, repo, number }, markerKey) {
  if (!markerKey) {
    throw new Error("marker-key is required to authenticate eligibility records");
  }
  const identity = `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}:${sha}`;
  return createHmac("sha256", markerKey).update(identity).digest("hex");
}

export function buildMarker(sha, reason, identity, markerKey) {
  // The reason comes from Dependabot metadata; keep it to plain text so it can
  // never close the comment early.
  const text = String(reason ?? "").replace(/[^\w .:/-]/gu, "") || "eligible update";
  const signature = markerSignature(sha, identity, markerKey);
  return [
    `${MARKER_PREFIX}${sha} signature=${signature} -->`,
    `Eligible for automatic merge at \`${sha.slice(0, 7)}\` (${text}). It merges once every required check passes, and a new push removes the eligibility.`
  ].join("\n");
}

// One sentence that explains a decision to people. The reason comes from policy
// input and API data, so keep it to plain text: no markup, links or mentions.
// Plain text only: no markup, mentions or links. GitHub turns `scheme://` and
// `www.` text into links, so those tokens are dropped before the allowlist.
const plainText = (value) =>
  String(value ?? "")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*|\bwww\.\S*/giu, "")
    .replace(/[^\w .:/[\]-]/gu, "")
    .replace(/ {2,}/gu, " ")
    .slice(0, 200)
    .trim()
    .replace(/\.+$/u, "");

export function buildNotice(lead, reason) {
  return `${NOTICE_PREFIX}\n${lead}: ${plainText(reason) || "manual review required"}.`;
}

// Why GitHub refused the merge, in its own words when the response has a usable
// message. `error.message` can carry an error list and a documentation link, so
// the response body is read instead. A ruleset refusal puts the blocking rule on
// the line after a generic header, so that line is used when it exists. Without
// a message, nothing more is claimed.
function refusalReason(error) {
  const lines = String(error.response?.data?.message ?? "")
    .split(/\n+/u)
    .map((line) => line.replace(/^[\s\-*]+/u, "").trim())
    .filter(Boolean);
  const line = /^repository rule violations found/iu.test(lines[0] ?? "") ? lines[1] : lines[0];
  const said = plainText(String(line ?? "").split(/\.\s/u)[0]);
  return said ? `GitHub refused the merge and said ${said}` : "GitHub has not allowed the merge yet";
}

export function parseMarker(body, identity, markerKey) {
  const match = MARKER_PATTERN.exec(String(body ?? ""));
  if (!match) {
    return null;
  }
  const [, sha, signature] = match;
  const expected = markerSignature(sha, identity, markerKey);
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    ? sha
    : null;
}

// Every commit must come from Dependabot: authored by the bot, committed by the
// bot or GitHub, and signed. `expected` is the commit count GitHub reports, so a
// truncated list (the API stops at 250) fails instead of passing partially.
export function commitProblems(commits, expected) {
  const problems = [];
  if (commits.length === 0 || commits.length !== expected) {
    problems.push(`listed ${commits.length} commits, expected ${expected}`);
  }
  for (const item of commits) {
    const short = String(item.sha).slice(0, 7);
    if (item.author?.login !== BOT_LOGIN) {
      problems.push(`commit ${short} is authored by ${item.author?.login ?? "an unknown user"}`);
    }
    if (!COMMITTER_LOGINS.has(item.committer?.login)) {
      problems.push(`commit ${short} is committed by ${item.committer?.login ?? "an unknown user"}`);
    }
    if (item.commit?.verification?.verified !== true) {
      problems.push(`commit ${short} does not have a verified signature`);
    }
  }
  return problems;
}

// A commit author is free text, so authorship alone can be forged by anyone who
// can push to the branch. The repository activity feed records who actually
// pushed. Its newest entry must be Dependabot's push of the head commit.
export function pushProblems(activities, headSha) {
  const latest = activities[0];
  if (!latest) {
    return ["the branch has no recorded push"];
  }
  if (latest.after !== headSha) {
    return ["the latest push to the branch does not end at the head commit"];
  }
  if (latest.actor?.login !== BOT_LOGIN) {
    return [`the head commit was pushed by ${latest.actor?.login ?? "an unknown user"}`];
  }
  return [];
}

// Review state that the bypass would otherwise override: a reviewer's pending
// change request and unresolved conversations.
export function reviewProblems(pullRequest) {
  const problems = [];
  for (const review of pullRequest?.latestReviews?.nodes ?? []) {
    if (review.state === "CHANGES_REQUESTED") {
      problems.push(`${review.author?.login ?? "a reviewer"} requested changes`);
    }
  }
  const threads = pullRequest?.reviewThreads;
  if (threads?.nodes?.some((t) => !t.isResolved)) {
    problems.push("review conversations are unresolved");
  } else if (threads?.pageInfo?.hasNextPage) {
    // Still blocks the merge, but says only what is known.
    problems.push("not all review conversations could be checked");
  }
  return problems;
}

export function holdProblems(labels, holdLabels = []) {
  const holds = new Set(holdLabels.map((name) => name.toLowerCase()));
  return (labels ?? [])
    .map((l) => String(l.name ?? l).toLowerCase())
    .filter((name) => holds.has(name))
    .map((name) => `the pull request has the ${name} label`);
}

// Checks that the pull request is Dependabot's work and nothing else. `pr` is the
// full pull request from the API.
export async function pullRequestProblems(github, { owner, repo, pr }, options = {}) {
  const { attempts = 1, delayMs = 0, wait = sleep } = options;
  const problems = [];
  if (pr.user?.login !== BOT_LOGIN || pr.user?.type !== "Bot") {
    problems.push(`the author is ${pr.user?.login ?? "unknown"}`);
  }
  if (pr.head.repo?.full_name !== pr.base.repo.full_name) {
    problems.push("the head branch is in a fork");
  }
  if (!pr.head.ref.startsWith("dependabot/")) {
    problems.push("the head branch is not a dependabot/ branch");
  }
  if (pr.base.ref !== pr.base.repo.default_branch) {
    problems.push("the base is not the default branch");
  }
  if (problems.length > 0) {
    return problems;
  }

  const commits = await github.paginate(github.rest.pulls.listCommits, {
    owner,
    repo,
    pull_number: pr.number,
    per_page: 100
  });
  problems.push(...commitProblems(commits, pr.commits));

  // The activity feed can trail a fresh push by a few seconds, so retry.
  let pushed = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { data } = await github.request("GET /repos/{owner}/{repo}/activity", {
      owner,
      repo,
      ref: `refs/heads/${pr.head.ref}`,
      direction: "desc",
      per_page: 5
    });
    pushed = pushProblems(data, pr.head.sha);
    if (pushed.length === 0) {
      break;
    }
    if (attempt < attempts) {
      await wait(delayMs);
    }
  }
  return [...problems, ...pushed];
}

// App-authored comments of this action, oldest first: the eligibility markers and
// the explanatory notices. A valid HMAC is required for a marker because
// repository writers can edit a comment without changing its original author.
// A notice carries no authority, so it is only matched by its prefix.
export async function findRecords(
  github,
  { owner, repo, number, appSlug, markerKey }
) {
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner,
    repo,
    issue_number: number,
    per_page: 100
  });
  const own = comments
    .filter((c) => c.user?.login === `${appSlug}[bot]` && c.user?.type === "Bot")
    .sort((a, b) => a.id - b.id);
  const markers = own
    .map((c) => ({
      id: c.id,
      body: c.body,
      sha: parseMarker(c.body, { owner, repo, number }, markerKey)
    }))
    .filter(
      (c) =>
        c.sha !== null || String(c.body ?? "").startsWith(MARKER_PREFIX)
    );
  const notices = own.filter((c) => String(c.body ?? "").startsWith(NOTICE_PREFIX));
  return { markers, notices };
}

async function deleteComments(github, { owner, repo }, comments) {
  for (const comment of comments) {
    await github.rest.issues.deleteComment({ owner, repo, comment_id: comment.id });
  }
}

// Keeps at most one notice on a Dependabot pull request: it is created when
// missing, rewritten only when the text changes, and duplicates are dropped.
async function recordNotice(github, { owner, repo, pr }, notices, body) {
  if (pr.user?.login !== BOT_LOGIN || pr.user?.type !== "Bot") {
    return;
  }
  const latest = notices.at(-1);
  if (latest) {
    if (latest.body !== body) {
      await github.rest.issues.updateComment({ owner, repo, comment_id: latest.id, body });
    }
    await deleteComments(github, { owner, repo }, notices.slice(0, -1));
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: pr.number, body });
  }
}

export async function markEligibility({ github, context, core }, options) {
  const { owner, repo } = context.repo;
  const { appSlug, markerKey } = options;
  const eligible = isTrue(options.eligible);
  const dryRun = isTrue(options.dryRun);
  const repositories = parseRepositories(options.repositories);

  // An empty list means the caller already decided this repository takes part.
  if (repositories.length > 0 && !isListed(repositories, `${owner}/${repo}`)) {
    core.info(`${owner}/${repo} is not in the repositories list. Nothing to do.`);
    return { outcome: "skipped" };
  }

  const evaluated = context.payload.pull_request;
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: evaluated.number });
  if (pr.head.sha !== evaluated.head.sha) {
    core.info("The pull request moved to a newer commit. The run for that commit decides.");
    return { outcome: "stale", sha: evaluated.head.sha };
  }

  const { markers, notices } = await findRecords(github, {
    owner,
    repo,
    number: pr.number,
    appSlug,
    markerKey
  });
  const problems = [];
  if (!eligible) {
    problems.push(`policy: ${options.reason || "manual review required"}`);
  } else {
    if (context.actor !== BOT_LOGIN) {
      problems.push(`the workflow was triggered by ${context.actor}`);
    }
    problems.push(
      ...(await pullRequestProblems(github, { owner, repo, pr }, { attempts: 4, delayMs: 5000, wait: options.wait }))
    );
  }

  if (problems.length > 0) {
    core.notice(`Not eligible for bypass merging: ${problems.join("; ")}`);
    if (!dryRun) {
      await deleteComments(github, { owner, repo }, markers);
      // Without a reason the policy did not decide (for example its step failed),
      // so there is nothing true to say about this head. An older explanation
      // would be stale, so it is removed.
      const reason = eligible ? problems[0] : options.reason;
      if (reason) {
        await recordNotice(github, { owner, repo, pr }, notices, buildNotice(NOT_ELIGIBLE, reason));
      } else {
        await deleteComments(github, { owner, repo }, notices);
      }
    }
    return { outcome: "cleared", problems };
  }

  const body = buildMarker(
    pr.head.sha,
    options.reason,
    { owner, repo, number: pr.number },
    markerKey
  );
  core.info(`Eligible at ${pr.head.sha}.`);
  if (dryRun) {
    return { outcome: "marked", sha: pr.head.sha, dryRun: true };
  }
  const latest = markers.at(-1);
  if (latest) {
    if (latest.body !== body) {
      await github.rest.issues.updateComment({ owner, repo, comment_id: latest.id, body });
    }
    await deleteComments(github, { owner, repo }, markers.slice(0, -1));
  } else {
    await github.rest.issues.createComment({ owner, repo, issue_number: pr.number, body });
  }
  await deleteComments(github, { owner, repo }, notices);
  return { outcome: "marked", sha: pr.head.sha };
}

const REVIEW_QUERY = `query ($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      latestOpinionatedReviews(first: 100, after: $cursor) {
        nodes { state author { login } }
        pageInfo { hasNextPage endCursor }
      }
      reviewThreads(first: 100) { nodes { isResolved } pageInfo { hasNextPage } }
    }
  }
}`;

async function getReviewState(github, { owner, repo, number }) {
  const reviews = [];
  let reviewThreads;
  let cursor = null;
  const cursors = new Set();
  do {
    const response = await github.graphql(REVIEW_QUERY, {
      owner,
      repo,
      number,
      cursor
    });
    const pullRequest = response.repository.pullRequest;
    const opinionated = pullRequest.latestOpinionatedReviews;
    if (!opinionated?.pageInfo || !Array.isArray(opinionated.nodes)) {
      throw new Error(`Invalid reviewer response for ${owner}/${repo}#${number}`);
    }
    reviews.push(...opinionated.nodes);
    reviewThreads ??= pullRequest.reviewThreads;
    if (
      opinionated.pageInfo.hasNextPage &&
      (!opinionated.pageInfo.endCursor ||
        cursors.has(opinionated.pageInfo.endCursor))
    ) {
      throw new Error(
        `Missing or repeated reviewer cursor for ${owner}/${repo}#${number}`
      );
    }
    cursor = opinionated.pageInfo.hasNextPage
      ? opinionated.pageInfo.endCursor
      : null;
    if (cursor) {
      cursors.add(cursor);
    }
  } while (cursor);
  return { latestReviews: { nodes: reviews }, reviewThreads };
}

// Decides one open pull request and returns { outcome, detail }, where outcome is
// "merged" or "skipped". Unexpected failures throw.
async function mergeOne(
  github,
  {
    owner,
    repo,
    summary,
    appSlug,
    markerKey,
    dryRun,
    mergeMethod,
    holdLabels
  }
) {
  const { markers, notices } = await findRecords(github, {
    owner,
    repo,
    number: summary.number,
    appSlug,
    markerKey
  });
  const marker = markers.at(-1);
  if (!marker || marker.sha !== summary.head.sha) {
    // A hold note only makes sense next to a current record. If the manager
    // removed the record meanwhile, the manager's own explanation stands and a
    // hold note written from an older snapshot is dropped.
    if (!dryRun) {
      await deleteComments(
        github,
        { owner, repo },
        notices.filter((n) => n.body.split("\n")[1]?.startsWith(`${ON_HOLD}:`))
      );
    }
    return {
      outcome: "skipped",
      detail: marker ? "eligibility was recorded for an older commit" : "no merge eligibility recorded"
    };
  }

  // The list response omits the commit count, so read the full pull request.
  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: summary.number });
  if (pr.head.sha !== marker.sha) {
    return { outcome: "skipped", detail: "the head commit changed while checking" };
  }
  // A hold, a failed guard or a refusal by GitHub is explained on the pull
  // request while the marker stays, so it merges once the cause is gone. The
  // note is removed only after the merge succeeds.
  const explain = async (reason) => {
    if (!dryRun) {
      await recordNotice(github, { owner, repo, pr }, notices, buildNotice(ON_HOLD, reason));
    }
  };
  const holds = holdProblems(pr.labels, holdLabels);
  if (pr.draft || holds.length > 0) {
    const reason = pr.draft ? "the pull request is a draft" : holds[0];
    await explain(reason);
    return { outcome: "skipped", detail: reason };
  }
  const review = await getReviewState(github, {
    owner,
    repo,
    number: summary.number
  });
  const problems = [
    ...(await pullRequestProblems(github, { owner, repo, pr })),
    ...reviewProblems(review)
  ];
  if (problems.length > 0) {
    await explain(problems[0]);
    return { outcome: "skipped", detail: problems.join("; ") };
  }

  if (dryRun) {
    return {
      outcome: "skipped",
      detail: `dry run: local eligibility checks passed; GitHub merge readiness was not tested (would merge with ${mergeMethod} at ${pr.head.sha})`
    };
  }
  try {
    // `sha` makes GitHub refuse the merge if the branch moved since the checks above.
    await github.rest.pulls.merge({
      owner,
      repo,
      pull_number: pr.number,
      merge_method: mergeMethod,
      sha: pr.head.sha
    });
  } catch (error) {
    if (!NOT_READY.has(error.status)) {
      throw error;
    }
    await explain(refusalReason(error));
    return { outcome: "skipped", detail: `GitHub refused the merge: ${error.message}` };
  }
  const detail = `merged (${mergeMethod}) at ${pr.head.sha}`;
  try {
    await deleteComments(github, { owner, repo }, notices);
  } catch (error) {
    // The merge already happened, so a leftover note must not report a failure.
    return { outcome: "merged", detail: `${detail}; the note could not be removed: ${error.message}` };
  }
  return { outcome: "merged", detail };
}

export async function mergeEligible({ github, context, core }, options) {
  const { appSlug, markerKey } = options;
  const dryRun = isTrue(options.dryRun);
  const mergeMethod = parseMergeMethod(options.mergeMethod);
  const holdLabels = parseList(options.holdLabels, /[\n,]+/u);
  const listed = parseRepositories(options.repositories);
  const repositories = listed.length > 0 ? listed : [`${context.repo.owner}/${context.repo.repo}`];

  const results = [];
  for (const fullName of repositories) {
    const [owner, repo] = fullName.split("/");
    try {
      const { data: info } = await github.rest.repos.get({ owner, repo });
      const open = await github.paginate(github.rest.pulls.list, {
        owner,
        repo,
        state: "open",
        base: info.default_branch,
        per_page: 100
      });
      const candidates = open.filter((p) => p.user?.login === BOT_LOGIN);
      core.info(`${fullName}: ${candidates.length} open Dependabot pull requests.`);
      for (const summary of candidates) {
        const where = `${fullName}#${summary.number}`;
        let result;
        try {
          result = await mergeOne(github, {
            owner,
            repo,
            summary,
            appSlug,
            markerKey,
            dryRun,
            mergeMethod,
            holdLabels
          });
        } catch (error) {
          result = { outcome: "error", detail: error.message };
        }
        core.info(`${where}: ${result.outcome} - ${result.detail}`);
        results.push({ where, ...result });
      }
    } catch (error) {
      const result = { outcome: "error", detail: error.message };
      core.info(`${fullName}: ${result.outcome} - ${result.detail}`);
      results.push({ where: fullName, ...result });
    }
  }

  await core.summary
    .addHeading("Dependabot merge", 2)
    .addTable([
      [
        { data: "Pull request", header: true },
        { data: "Outcome", header: true },
        { data: "Detail", header: true }
      ],
      ...results.map((r) => [r.where, r.outcome, r.detail])
    ])
    .write();

  const errors = results.filter((r) => r.outcome === "error");
  if (errors.length > 0) {
    core.setFailed(`${errors.length} pull requests failed unexpectedly: ${errors.map((e) => e.where).join(", ")}`);
  }
  return {
    merged: results.filter((r) => r.outcome === "merged").map((r) => r.where),
    results
  };
}

export default async function run({ github, context, core }, options) {
  if (options.mode === "mark") {
    return markEligibility({ github, context, core }, options);
  }
  if (options.mode === "merge") {
    return mergeEligible({ github, context, core }, options);
  }
  throw new Error(`mode must be "mark" or "merge", got "${options.mode}"`);
}
