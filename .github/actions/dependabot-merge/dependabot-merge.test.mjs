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

// Run with: node --test .github/actions/dependabot-merge/dependabot-merge.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import run, {
  MARKER_PREFIX,
  buildMarker,
  buildNotice,
  commitProblems,
  isListed,
  parseList,
  parseMarker,
  parseMergeMethod,
  parseRepositories,
  pushProblems,
  reviewProblems
} from "./dependabot-merge.mjs";

const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);
const APP = "radius-dependabot-manager";
const MARKER_KEY = "the same secret in mark and merge";
const IDENTITY = { owner: "o", repo: "r", number: 7 };
const HOLD_LABELS = "pr:do-not-merge,\npr:needs-author-response";
const QUEUE_RULES = [
  { type: "merge_queue" },
  { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci", integration_id: 42 }] } }
];
const CI = {
  __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "SUCCESS",
  isRequired: true, checkSuite: { app: { databaseId: 42 } }
};
const HUMAN_REVIEW = {
  state: "APPROVED",
  author: { login: "reviewer", __typename: "User" },
  authorCanPushToRepository: true,
  commit: { oid: SHA }
};

function pull(overrides = {}) {
  return {
    number: 7,
    draft: false,
    mergeable: "MERGEABLE",
    labels: [],
    commits: 1,
    user: { login: "dependabot[bot]", type: "Bot" },
    head: { sha: SHA, ref: "dependabot/github_actions/x-1", repo: { full_name: "o/r" } },
    base: { ref: "main", repo: { full_name: "o/r", default_branch: "main" } },
    ...overrides
  };
}

function botCommit(overrides = {}) {
  return {
    sha: SHA,
    author: { login: "dependabot[bot]" },
    committer: { login: "web-flow" },
    commit: { verification: { verified: true } },
    ...overrides
  };
}

function appComment(
  id,
  sha,
  login = `${APP}[bot]`,
  type = "Bot",
  updatedAt = "2026-01-01T00:00:00Z"
) {
  return {
    id,
    user: { login, type },
    updated_at: updatedAt,
    body: buildMarker(sha, "eligible", IDENTITY, MARKER_KEY)
  };
}

const NOT_ELIGIBLE = "Not eligible for automatic merge";
const ON_HOLD = "Automatic merge is on hold";

function noticeComment(id, text, login = `${APP}[bot]`, type = "Bot") {
  return { id, user: { login, type }, body: buildNotice(NOT_ELIGIBLE, text) };
}

// The one-sentence text of each notice on the pull request.
const sentences = (github) =>
  github.state.comments.filter((c) => c.body.startsWith("<!-- dependabot-merge:notice -->")).map((c) => c.body.split("\n")[1]);
const markers = (github) =>
  github.state.comments.filter((c) => c.body.startsWith(MARKER_PREFIX));

// In-memory GitHub client. It serves the same pull requests for every repository
// and records which ones were listed. `activity` may be a function of the call
// number to model the feed trailing a fresh push. `mergeStatus` makes the merge
// call fail with that HTTP status and `mergeMessage` as the message in the
// response body; `state.refusal` can be cleared to let a later merge succeed.
function fakeGitHub({
  pulls = [pull()],
  listedPulls = pulls,
  commits = [botCommit()],
  activity = [{ after: SHA, actor: { login: "dependabot[bot]" } }],
  comments = [],
  reviews = [],
  threads = [],
  mergeStatus,
  mergeMessage,
  graphqlPages,
  repoError,
  listError,
  rules = [],
  rulePage,
  queuePull = {},
  checks = [CI],
  checkSha = SHA,
  checkPage,
  enqueueError,
  enqueuePayload = { mergeQueueEntry: { id: "entry" } },
  mergeQueueEnabled,
  queueConfigError,
  timelineRemoval,
  statusApps = { "test-app": 42 }
} = {}) {
  const queueEnabled = mergeQueueEnabled ?? rules.some((rule) => rule.type === "merge_queue");
  const state = {
    comments: [...comments],
    writes: [],
    merges: [],
    ruleRequests: [],
    listed: [],
    refusal: mergeStatus ? { status: mergeStatus, message: mergeMessage } : null,
    activityCalls: 0,
    graphqlCursors: [],
    appLookups: [],
    nextId: 1000
  };
  const github = {
    state,
    paginate: async (method, params) => {
      if (typeof method === "string") {
        return rules;
      }
      return (await method(params)).data;
    },
    request: async (route, params) => {
      if (route === "GET /repos/{owner}/{repo}/rules/branches/{branch}") {
        state.ruleRequests.push(params);
        return rulePage ? rulePage(params) : { data: rules, headers: {} };
      }
      assert.equal(route, "GET /repos/{owner}/{repo}/activity");
      state.activityCalls += 1;
      return { data: typeof activity === "function" ? activity(state.activityCalls) : activity };
    },
    graphql: async (query, { cursor, number, pullRequestId, expectedHeadOid }) => {
      if (query.includes("mutation Enqueue")) {
        assert.match(query, /enqueuePullRequest\(input: \{ pullRequestId: \$pullRequestId, expectedHeadOid: \$expectedHeadOid \}\)/u);
        state.writes.push({ enqueue: pullRequestId, expectedHeadOid });
        if (enqueueError) throw enqueueError;
        return { enqueuePullRequest: enqueuePayload };
      }
      if (query.includes("query QueueAdmission")) {
        return { repository: { pullRequest: {
          id: `PR_${number}`, headRefOid: SHA, baseRefName: "main", baseRefOid: OLD_SHA,
          author: { login: "dependabot[bot]", __typename: "Bot" },
          baseRef: { branchProtectionRule: null },
          isInMergeQueue: false, isMergeQueueEnabled: queueEnabled, reviewDecision: "APPROVED",
          timelineItems: { nodes: timelineRemoval ? [timelineRemoval] : [] },
          ...(typeof queuePull === "function" ? queuePull(number) : queuePull)
        } } };
      }
      if (query.includes("query QueueConfiguration")) {
        if (queueConfigError) {
          throw queueConfigError;
        }
        return { repository: { pullRequest: { baseRefName: "main", isMergeQueueEnabled: queueEnabled } } };
      }
      if (query.includes("statusCheckRollup")) {
        return { repository: { pullRequest: { commits: { nodes: [{ commit: {
          oid: checkSha, statusCheckRollup: { contexts: { nodes: checks, pageInfo: { hasNextPage: false } } },
          ...checkPage?.(cursor)
        } }] } } } };
      }
      assert.match(query, /latestOpinionatedReviews/u);
      state.graphqlCursors.push(cursor);
      if (graphqlPages) {
        return graphqlPages[cursor ?? "first"];
      }
      return {
        repository: {
          pullRequest: {
            baseRefOid: OLD_SHA,
            headRefOid: SHA,
            latestOpinionatedReviews: {
              nodes: reviews,
              pageInfo: { hasNextPage: false, endCursor: null }
            },
            reviewThreads: { nodes: threads, pageInfo: { hasNextPage: false } }
          }
        }
      };
    },
    rest: {
      apps: {
        getBySlug: async ({ app_slug }) => {
          state.appLookups.push(app_slug);
          const id = statusApps[app_slug];
          if (id == null) {
            throw Object.assign(new Error(`App ${app_slug} not found`), { status: 404 });
          }
          return { data: { id } };
        }
      },
      repos: {
        get: async ({ repo }) => {
          if (repo === repoError) {
            throw new Error(`repository ${repo} unavailable`);
          }
          return { data: { default_branch: "main" } };
        },
        getContent: async () => ({
          data: {
            type: "file",
            encoding: "base64",
            content: Buffer.from("* @o/core\n").toString("base64")
          }
        })
      },
      pulls: {
        list: async ({ owner, repo }) => {
          if (repo === listError) {
            throw new Error(`pull requests for ${repo} unavailable`);
          }
          state.listed.push(`${owner}/${repo}`);
          return { data: listedPulls };
        },
        get: async ({ pull_number }) => ({ data: pulls.find((p) => p.number === pull_number) }),
        listCommits: async () => ({ data: commits }),
        merge: async (params) => {
          state.writes.push({ merge: params.pull_number, sha: params.sha });
          if (state.refusal) {
            const { status, message } = state.refusal;
            // Like Octokit, the error message adds the error list and a link to the response message.
            throw Object.assign(
              new Error(`${message ?? "Validation Failed"}: {"resource":"x"} - https://docs.github.com/rest`),
              { status, response: { data: message ? { message } : {} } }
            );
          }
          state.merges.push(params);
          return { data: { merged: true } };
        }
      },
      issues: {
        listComments: async ({ issue_number }) => ({
          data: state.comments.filter((c) => (c.issue_number ?? 7) === issue_number)
        }),
        createComment: async ({ issue_number, body }) => {
          state.writes.push("create");
          state.comments.push({ id: state.nextId++, issue_number, user: { login: `${APP}[bot]`, type: "Bot" }, body });
          return { data: {} };
        },
        updateComment: async ({ comment_id, body }) => {
          state.writes.push("update");
          state.comments.find((c) => c.id === comment_id).body = body;
          return { data: {} };
        },
        deleteComment: async ({ comment_id }) => {
          state.writes.push("delete");
          state.comments = state.comments.filter((c) => c.id !== comment_id);
          return { data: {} };
        }
      }
    }
  };
  return github;
}

function fakeCore() {
  const calls = { info: [], notice: [], failed: [] };
  const summary = {
    addHeading: () => summary,
    addTable: () => summary,
    write: async () => summary
  };
  return {
    calls,
    summary,
    info: (m) => calls.info.push(m),
    notice: (m) => calls.notice.push(m),
    setFailed: (m) => calls.failed.push(m)
  };
}

function markContext(overrides = {}) {
  return {
    repo: { owner: "o", repo: "r" },
    actor: "dependabot[bot]",
    payload: { pull_request: { number: 7, head: { sha: SHA }, base: { ref: "main" } } },
    ...overrides
  };
}

function mark(github, options = {}, context = markContext()) {
  const core = fakeCore();
  return run(
    { github, context, core },
    {
      mode: "mark",
      appSlug: APP,
      markerKey: MARKER_KEY,
      repositories: "o/r",
      eligible: "true",
      reason: "eligible npm patch update",
      wait: async () => {},
      ...options
    }
  ).then((result) => ({ result, core }));
}

function merge(github, options = {}) {
  const core = fakeCore();
  return run(
    { github, context: markContext(), core },
    {
      mode: "merge",
      appSlug: APP,
      markerKey: MARKER_KEY,
      repositories: "o/r",
      holdLabels: HOLD_LABELS,
      ...options
    }
  ).then((result) => ({ result, core }));
}

function route(github, repositories = "o/r") {
  return run({ github, context: markContext(), core: fakeCore() }, { mode: "route", repositories });
}

test("repositories are owner/repo names, de-duplicated and matched case-insensitively", () => {
  const repositories = parseRepositories("Radius-Project/bicep-types-aws,\nradius-project/docs radius-project/BICEP-types-aws");
  assert.deepEqual(repositories, ["Radius-Project/bicep-types-aws", "radius-project/docs"]);
  assert.equal(isListed(repositories, "radius-project/bicep-types-aws"), true);
  assert.equal(isListed(repositories, "radius-project/blog"), false);
  assert.deepEqual(parseRepositories(" \n"), []);
  assert.deepEqual(parseRepositories(undefined), []);
  assert.throws(() => parseRepositories("bicep-types-aws"), /owner\/repo/u);
  assert.throws(() => parseRepositories("o/r, o/r/extra"), /o\/r\/extra/u);
});

test("lists split on the separator that the caller picks and drop empty items", () => {
  assert.deepEqual(parseList("a, b\nc"), ["a", "b", "c"]);
  assert.deepEqual(parseList("do not merge,\n needs author ", /[\n,]+/u), ["do not merge", "needs author"]);
  assert.deepEqual(parseList(undefined), []);
});

test("the merge method defaults to squash and rejects unknown values", () => {
  assert.equal(parseMergeMethod(""), "squash");
  assert.equal(parseMergeMethod("Rebase"), "rebase");
  assert.throws(() => parseMergeMethod("fast-forward"), /merge-method must be/u);
});

test("marker round-trips the SHA and strips markup from the reason", () => {
  const body = buildMarker(SHA, "eligible --> <script>x</script> update", IDENTITY, MARKER_KEY);
  assert.equal(parseMarker(body, IDENTITY, MARKER_KEY), SHA);
  assert.match(body.split("\n")[0], new RegExp(`^<!-- dependabot-merge:eligible sha=${SHA} signature=[0-9a-f]{64} -->$`, "u"));
  assert.ok(!body.includes("<script>"));
  assert.equal(parseMarker(`text\n${body}`, IDENTITY, MARKER_KEY), null);
  assert.equal(parseMarker("<!-- dependabot-merge:eligible sha=abc -->", IDENTITY, MARKER_KEY), null);
  assert.equal(parseMarker(body.replace(SHA, OLD_SHA), IDENTITY, MARKER_KEY), null);
  assert.equal(parseMarker(body, { ...IDENTITY, number: 8 }, MARKER_KEY), null);
});

test("commits must be authored by Dependabot, committed by it or GitHub, and signed", () => {
  assert.deepEqual(commitProblems([botCommit()], 1), []);
  assert.deepEqual(commitProblems([botCommit({ committer: { login: "dependabot[bot]" } })], 1), []);
  assert.match(commitProblems([botCommit({ author: { login: "alice" } })], 1)[0], /authored by alice/u);
  assert.match(commitProblems([botCommit({ committer: { login: "alice" } })], 1)[0], /committed by alice/u);
  assert.match(
    commitProblems([botCommit({ commit: { verification: { verified: false } } })], 1)[0],
    /verified signature/u
  );
  assert.match(commitProblems([botCommit()], 2)[0], /expected 2/u);
  assert.match(commitProblems([], 0)[0], /expected 0/u);
});

test("the newest push must be Dependabot's push of the head commit", () => {
  const bot = { login: "dependabot[bot]" };
  assert.deepEqual(pushProblems([{ after: SHA, actor: bot }], SHA), []);
  assert.match(pushProblems([{ after: SHA, actor: { login: "alice" } }], SHA)[0], /pushed by alice/u);
  assert.match(pushProblems([{ after: OLD_SHA, actor: bot }], SHA)[0], /does not end at the head/u);
  assert.match(pushProblems([], SHA)[0], /no recorded push/u);
});

test("requested changes and open conversations block the merge", () => {
  assert.deepEqual(reviewProblems({ latestReviews: { nodes: [{ state: "APPROVED" }] }, reviewThreads: { nodes: [] } }), []);
  assert.match(
    reviewProblems({ latestReviews: { nodes: [{ state: "CHANGES_REQUESTED", author: { login: "alice" } }] } })[0],
    /alice requested changes/u
  );
  assert.match(
    reviewProblems({ reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } } })[0],
    /unresolved/u
  );
  assert.match(reviewProblems({ reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } } })[0], /could be checked/u);
  assert.match(
    reviewProblems({ reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: true } } })[0],
    /unresolved/u
  );
});

test("review lookup retains active change requests and paginates all reviewers", async () => {
  const firstPage = {
    repository: {
      pullRequest: {
        latestOpinionatedReviews: {
          nodes: Array.from({ length: 100 }, () => ({ state: "APPROVED" })),
          pageInfo: { hasNextPage: true, endCursor: "cursor1" }
        },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } }
      }
    }
  };
  const secondPage = {
    repository: {
      pullRequest: {
        latestOpinionatedReviews: {
          nodes: [
            { state: "CHANGES_REQUESTED", author: { login: "alice" } }
          ],
          pageInfo: { hasNextPage: false, endCursor: null }
        },
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } }
      }
    }
  };
  const github = fakeGitHub({
    comments: [appComment(1, SHA)],
    graphqlPages: { first: firstPage, cursor1: secondPage }
  });
  const { result } = await merge(github);
  assert.equal(result.results[0].outcome, "skipped", result.results[0].detail);
  assert.match(result.results[0].detail, /alice requested changes/u);
  assert.deepEqual(github.state.graphqlCursors, [null, "cursor1"]);
});

test("mark does nothing in a repository that is not listed", async () => {
  const github = fakeGitHub();
  const { result } = await mark(github, { repositories: "o/other" });
  assert.equal(result.outcome, "skipped");
  assert.equal(github.state.comments.length, 0);
  assert.equal(github.state.activityCalls, 0);
});

test("mark acts on the current repository when no list is given", async () => {
  const github = fakeGitHub();
  const { result } = await mark(github, { repositories: "" });
  assert.equal(result.outcome, "marked");
});

test("mark records the exact head SHA of an eligible Dependabot pull request", async () => {
  const github = fakeGitHub();
  const { result } = await mark(github);
  assert.equal(result.outcome, "marked");
  assert.equal(github.state.comments.length, 1);
  assert.equal(parseMarker(github.state.comments[0].body, IDENTITY, MARKER_KEY), SHA);
});

test("mark moves the existing record to the new SHA and drops duplicates", async () => {
  const github = fakeGitHub({ comments: [appComment(1, OLD_SHA), appComment(2, OLD_SHA)] });
  await mark(github);
  assert.equal(github.state.comments.length, 1);
  assert.equal(github.state.comments[0].id, 2);
  assert.equal(parseMarker(github.state.comments[0].body, IDENTITY, MARKER_KEY), SHA);
});

test("mark waits for the activity feed to catch up with the push", async () => {
  const github = fakeGitHub({
    activity: (call) => [{ after: call < 3 ? OLD_SHA : SHA, actor: { login: "dependabot[bot]" } }]
  });
  const { result } = await mark(github);
  assert.equal(result.outcome, "marked");
  assert.equal(github.state.activityCalls, 3);
});

test("mark leaves a stale run alone, because the newer commit has its own run", async () => {
  const github = fakeGitHub({ pulls: [pull({ head: { ...pull().head, sha: OLD_SHA } })], comments: [appComment(1, OLD_SHA)] });
  const { result } = await mark(github);
  assert.equal(result.outcome, "stale");
  assert.equal(github.state.comments.length, 1);
});

test("mark removes the record and explains why when the policy does not allow the update", async () => {
  const github = fakeGitHub({ comments: [appComment(1, SHA)] });
  const { result } = await mark(github, { eligible: "false", reason: "major update" });
  assert.equal(result.outcome, "cleared");
  assert.deepEqual(markers(github), []);
  assert.deepEqual(sentences(github), ["Not eligible for automatic merge: major update."]);
});

test("mark keeps one notice, rewrites it only when the reason changes and does not repeat it", async () => {
  const github = fakeGitHub({ comments: [noticeComment(1, "major update"), noticeComment(2, "major update")] });
  await mark(github, { eligible: "false", reason: "major update" });
  assert.deepEqual(github.state.writes, ["delete"]);
  assert.deepEqual(github.state.comments.map((c) => c.id), [2]);

  github.state.writes.length = 0;
  await mark(github, { eligible: "false", reason: "major update" });
  assert.deepEqual(github.state.writes, []);

  await mark(github, { eligible: "false", reason: "maintainer changes detected" });
  assert.deepEqual(github.state.writes, ["update"]);
  assert.deepEqual(sentences(github), ["Not eligible for automatic merge: maintainer changes detected."]);
  assert.equal(github.state.comments[0].id, 2);
});

test("mark drops the notice when the pull request becomes eligible and a notice never authorizes", async () => {
  const github = fakeGitHub({ comments: [noticeComment(1, "major update")] });
  assert.equal(markers(github).length, 0);
  const { result } = await mark(github);
  assert.equal(result.outcome, "marked");
  assert.deepEqual(sentences(github), []);
  assert.equal(parseMarker(github.state.comments[0].body, IDENTITY, MARKER_KEY), SHA);
  assert.equal(github.state.comments.length, 1);
  assert.equal(parseMarker(noticeComment(1, "eligible").body, IDENTITY, MARKER_KEY), null);
});

test("mark states only a reason that the policy gave and sanitizes it", async () => {
  const undecided = fakeGitHub();
  await mark(undecided, { eligible: "false", reason: "" });
  assert.deepEqual(undecided.state.comments, []);

  const github = fakeGitHub();
  await mark(github, { eligible: "false", reason: "major update @alice [x](y) <b>\nnext</b>" });
  assert.deepEqual(sentences(github), ["Not eligible for automatic merge: major update alice [x]y bnext/b."]);
});

test("mark never copies a link into a notice", () => {
  for (const reason of [
    "see https://example.com/a?b=c now",
    "see http://example.com now",
    "see www.example.com now",
    "see ftp://example.com/x now"
  ]) {
    const [, text] = buildNotice(NOT_ELIGIBLE, reason).split("\n");
    assert.equal(text, `${NOT_ELIGIBLE}: see now.`, reason);
  }
});

test("mark removes an older explanation when the policy gave no decision for the new head", async () => {
  const github = fakeGitHub({ comments: [appComment(1, OLD_SHA), noticeComment(2, "major update")] });
  await mark(github, { eligible: "false", reason: "" });
  assert.deepEqual(github.state.comments, []);
});

test("mark ignores comments that are not its own notice and writes nothing in a dry run", async () => {
  const bystanders = [
    noticeComment(1, "major update", "alice", "User"),
    noticeComment(2, "major update", "other-app[bot]")
  ];
  const github = fakeGitHub({ comments: bystanders });
  await mark(github, { eligible: "false", reason: "major update" });
  assert.deepEqual(github.state.comments.slice(0, 2), bystanders);
  assert.equal(github.state.comments.length, 3);

  const dry = fakeGitHub();
  await mark(dry, { eligible: "false", reason: "major update", dryRun: "true" });
  assert.deepEqual(dry.state.writes, []);
});

test("mark refuses a run that a person triggered", async () => {
  const github = fakeGitHub();
  const { result } = await mark(github, {}, markContext({ actor: "alice" }));
  assert.equal(result.outcome, "cleared");
  assert.match(result.problems[0], /triggered by alice/u);
  assert.deepEqual(markers(github), []);
  assert.deepEqual(sentences(github), ["Not eligible for automatic merge: the workflow was triggered by alice."]);
});

test("mark refuses a branch with a commit that is not Dependabot's", async () => {
  const github = fakeGitHub({
    pulls: [pull({ commits: 2 })],
    commits: [botCommit(), botCommit({ sha: "c".repeat(40), author: { login: "alice" } })],
    comments: [appComment(1, OLD_SHA)]
  });
  const { result } = await mark(github);
  assert.equal(result.outcome, "cleared");
  assert.match(result.problems.join(), /authored by alice/u);
  assert.deepEqual(markers(github), []);
  assert.match(sentences(github)[0], /^Not eligible for automatic merge: commit c{7} is authored by alice\.$/u);
});

test("mark refuses a head commit that a person pushed under Dependabot's name", async () => {
  const github = fakeGitHub({ activity: [{ after: SHA, actor: { login: "alice" } }] });
  const { result } = await mark(github);
  assert.equal(result.outcome, "cleared");
  assert.match(result.problems.join(), /pushed by alice/u);
  assert.deepEqual(sentences(github), ["Not eligible for automatic merge: the head commit was pushed by alice."]);
});

test("mark refuses pull requests from other authors, forks and other branches", async () => {
  for (const overrides of [
    { user: { login: "alice", type: "User" } },
    { head: { ...pull().head, repo: { full_name: "fork/r" } } },
    { head: { ...pull().head, ref: "feature/x" } },
    { base: { ref: "release/1.0", repo: { full_name: "o/r", default_branch: "main" } } }
  ]) {
    const pr = pull(overrides);
    const github = fakeGitHub({ pulls: [pr] });
    const { result } = await mark(github, {}, markContext({ payload: { pull_request: pr } }));
    assert.equal(result.outcome, "cleared");
    assert.deepEqual(markers(github), []);
  }
});

test("mark does not comment on a pull request that Dependabot did not open", async () => {
  const github = fakeGitHub({ pulls: [pull({ user: { login: "alice", type: "User" } })] });
  await mark(github);
  await mark(github, { eligible: "false", reason: "major update" });
  assert.deepEqual(github.state.writes, []);
});

test("mark changes nothing in a dry run", async () => {
  const github = fakeGitHub({ comments: [appComment(1, OLD_SHA)] });
  const { result } = await mark(github, { dryRun: "true" });
  assert.equal(result.outcome, "marked");
  assert.equal(parseMarker(github.state.comments[0].body, IDENTITY, MARKER_KEY), OLD_SHA);
});

test("merge squash-merges an eligible pull request pinned to its head SHA", async () => {
  const github = fakeGitHub({ comments: [appComment(1, SHA)] });
  const { result, core } = await merge(github);
  assert.deepEqual(result.merged, ["o/r#7"]);
  assert.deepEqual(github.state.merges, [
    { owner: "o", repo: "r", pull_number: 7, merge_method: "squash", sha: SHA }
  ]);
  assert.deepEqual(core.calls.failed, []);
});

test("the manager reports a queue only on enrolled branches, including a rule on the next page", async () => {
  const github = fakeGitHub({
    rulePage: ({ page }) => page === 1
      ? { data: [{ type: "deletion" }], headers: { link: '<url?page=2>; rel="next"' } }
      : { data: QUEUE_RULES, headers: {} }
  });
  assert.equal((await route(github)).queueRequired, true);
  assert.deepEqual(github.state.writes, []);
  assert.deepEqual(github.state.ruleRequests.map(({ branch, page }) => [branch, page]), [["main", 1], ["main", 2]]);
  const outside = fakeGitHub({ rules: QUEUE_RULES });
  assert.equal((await route(outside, "o/other")).queueRequired, false);
  assert.deepEqual(outside.state.ruleRequests, []);
  assert.equal((await route(fakeGitHub())).queueRequired, false);
});

test("effective queue detection catches classic-only queues in both routing paths", async () => {
  const classic = fakeGitHub({ mergeQueueEnabled: true });
  assert.equal((await route(classic)).queueRequired, true);

  const scheduled = fakeGitHub({
    rules: [QUEUE_RULES[1]],
    pulls: [pull()],
    comments: [appComment(1, SHA)],
    reviews: [HUMAN_REVIEW],
    mergeQueueEnabled: true
  });
  const outside = await merge(scheduled);
  assert.match(outside.result.results[0].detail, /manual queue handoff/u);
  assert.deepEqual(scheduled.state.writes, []);

  const pilot = fakeGitHub({
    rules: [QUEUE_RULES[1]],
    pulls: [pull()],
    comments: [appComment(1, SHA)],
    reviews: [HUMAN_REVIEW],
    mergeQueueEnabled: true
  });
  const admitted = await merge(pilot, { queueRepositories: "o/r" });
  assert.equal(admitted.result.results[0].outcome, "queued", admitted.result.results[0].detail);
  assert.deepEqual(pilot.state.writes, [{ enqueue: "PR_7", expectedHeadOid: SHA }]);
});

function twoEligible(setup = {}) {
  const comments = [7, 8].map((number) => ({
    ...appComment(number, SHA),
    issue_number: number,
    body: buildMarker(SHA, "eligible", { ...IDENTITY, number }, MARKER_KEY)
  }));
  return fakeGitHub({
    rules: QUEUE_RULES, reviews: [HUMAN_REVIEW], pulls: [pull({ number: 8 }), pull()], comments, ...setup
  });
}

test("queue pilot hands one approved head to GitHub without writing the branch or marker", async () => {
  const github = twoEligible();
  const { result } = await merge(github, { queueRepositories: "O/R" });
  assert.deepEqual(github.state.writes, [{ enqueue: "PR_7", expectedHeadOid: SHA }]);
  assert.equal(result.results[0].outcome, "queued");
  assert.deepEqual(result.merged, []);

  const outside = twoEligible();
  assert.match((await merge(outside)).result.results[0].detail, /manual queue handoff/u);
  assert.deepEqual(outside.state.writes, []);

  const ordinary = twoEligible({ rules: [] });
  const legacy = await merge(ordinary, { queueRepositories: "o/r" });
  assert.deepEqual(legacy.result.merged, ["o/r#8", "o/r#7"]);
  assert.deepEqual(ordinary.state.writes, [{ merge: 8, sha: SHA }, { merge: 7, sha: SHA }]);
});

test("queue admission waits for real review, current eligibility and provider-matched checks", async () => {
  for (const [setup, detail, expectedWrites = []] of [
    [{ reviews: [{ state: "APPROVED", author: { login: `${APP}[bot]`, __typename: "Bot" } }] }, /approval/u],
    [{ reviews: [{ ...HUMAN_REVIEW, authorCanPushToRepository: false }] }, /approval/u],
    [{ queuePull: { reviewDecision: "REVIEW_REQUIRED" } }, /approval/u],
    [{ queuePull: { reviewDecision: null } }, /approval/u],
    [{ reviews: [{ ...HUMAN_REVIEW, state: "DISMISSED" }] }, /approval/u],
    [{ reviews: [{ ...HUMAN_REVIEW, state: "CHANGES_REQUESTED" }] }, /requested changes/u, ["create", "create"]],
    [{ comments: [appComment(1, OLD_SHA)], pulls: [pull()] }, /older commit/u],
    [{ queuePull: { headRefOid: OLD_SHA } }, /changed/u],
    [{ checkSha: OLD_SHA }, /required checks/u],
    [{ checks: [] }, /required checks/u],
    [{ checks: [{ ...CI, status: "IN_PROGRESS", conclusion: null }] }, /required checks/u],
    [{ checks: [{ ...CI, conclusion: "FAILURE" }] }, /required checks/u],
    [{ checks: [{ ...CI, checkSuite: { app: { databaseId: 123 } } }] }, /required checks/u],
    [{ queuePull: { isInMergeQueue: true } }, /already in/u],
    [{ activity: [{ after: SHA, actor: { login: `${APP}[bot]` } }] }, /was pushed by/u, ["create", "create"]]
  ]) {
    const github = twoEligible(setup);
    const { result } = await merge(github, { queueRepositories: "o/r" });
    assert.match(result.results[0].detail, detail);
    assert.deepEqual(github.state.writes, expectedWrites);
  }
});

test("queue handoff clears a resolved hold notice without changing the eligibility marker", async () => {
  const held = pull({ labels: [{ name: "pr:do-not-merge" }] });
  const marker = appComment(1, SHA);
  const github = twoEligible({ pulls: [held], comments: [marker] });
  const options = { queueRepositories: "o/r" };
  await merge(github, options);
  assert.deepEqual(sentences(github), ["Automatic merge is on hold: the pull request has the pr:do-not-merge label."]);

  held.labels = [];
  github.state.writes.length = 0;
  await merge(github, { ...options, dryRun: true });
  assert.deepEqual(github.state.writes, []);
  const { result } = await merge(github, options);
  assert.equal(result.results[0].outcome, "queued");
  assert.deepEqual(github.state.writes, ["delete", { enqueue: "PR_7", expectedHeadOid: SHA }]);
  assert.deepEqual(github.state.comments, [marker]);
});

test("a null aggregate review decision is inferred only from current authorized ruleset approvals", async () => {
  const rules = [
    ...QUEUE_RULES,
    {
      type: "pull_request",
      parameters: {
        required_approving_review_count: 1,
        require_code_owner_review: true,
        require_last_push_approval: false,
        required_reviewers: []
      }
    }
  ];
  const codeOwnerReview = {
    ...HUMAN_REVIEW,
    onBehalfOf: {
      totalCount: 1,
      nodes: [{ slug: "core", organization: { login: "o" } }]
    }
  };
  const github = twoEligible({
    rules,
    queuePull: { reviewDecision: null },
    reviews: [codeOwnerReview]
  });
  const { result, core } = await merge(github, { queueRepositories: "o/r" });
  assert.equal(result.results[0].outcome, "queued", result.results[0].detail);
  assert.deepEqual(github.state.writes, [{ enqueue: "PR_7", expectedHeadOid: SHA }]);
});

test("pinned commit-status checks pass only when their creating App matches", async () => {
  const status = {
    __typename: "StatusContext",
    context: "ci",
    state: "SUCCESS",
    isRequired: true,
    creator: { __typename: "Bot", login: "test-app[bot]" }
  };
  const accepted = twoEligible({ checks: [status] });
  const { result } = await merge(accepted, { queueRepositories: "o/r" });
  assert.equal(result.results[0].outcome, "queued");
  assert.deepEqual(accepted.state.appLookups, ["test-app"]);

  const rejected = twoEligible({ checks: [status], statusApps: { "test-app": 99 } });
  const mismatch = await merge(rejected, { queueRepositories: "o/r" });
  assert.match(mismatch.result.results[0].detail, /required checks/u);
  assert.deepEqual(rejected.state.writes, []);
});

test("known conflicts and failed merge-group heads do not consume queue admission", async () => {
  const conflict = fakeGitHub({
    rules: QUEUE_RULES,
    pulls: [pull({ mergeable: "CONFLICTING" })],
    comments: [appComment(1, SHA)],
    reviews: [HUMAN_REVIEW]
  });
  const conflictResult = await merge(conflict, { queueRepositories: "o/r" });
  assert.match(conflictResult.result.results[0].detail, /merge conflicts/u);
  assert.deepEqual(conflict.state.writes, []);

  const removal = { reason: "failed_checks", createdAt: "2026-02-01T00:00:00Z" };
  const failedHead = fakeGitHub({
    rules: QUEUE_RULES,
    comments: [appComment(1, SHA)],
    reviews: [HUMAN_REVIEW],
    timelineRemoval: removal
  });
  const failedResult = await merge(failedHead, { queueRepositories: "o/r" });
  assert.match(failedResult.result.results[0].detail, /new Dependabot head/u);
  assert.deepEqual(failedHead.state.writes, []);

  const newHead = fakeGitHub({
    rules: QUEUE_RULES,
    comments: [appComment(1, SHA, `${APP}[bot]`, "Bot", "2026-02-02T00:00:00Z")],
    reviews: [HUMAN_REVIEW],
    timelineRemoval: removal
  });
  const retryResult = await merge(newHead, { queueRepositories: "o/r" });
  assert.equal(retryResult.result.results[0].outcome, "queued");
});

test("dry run and failure never advance to another queue mutation or fall back to merge", async () => {
  const preview = twoEligible();
  const { result } = await merge(preview, { queueRepositories: "o/r", dryRun: true });
  assert.deepEqual(result.results.map((r) => r.outcome), ["would-queue"]);
  assert.deepEqual(preview.state.writes, []);

  for (const [setup, outcome] of [
    [{ enqueueError: Object.assign(new Error("not ready"), { errors: [{ type: "UNPROCESSABLE" }] }) }, "refused"],
    [{ enqueueError: new Error("connection lost after submission") }, "error"],
    [{ enqueuePayload: {} }, "error"]
  ]) {
    const github = twoEligible(setup);
    const attempt = await merge(github, { queueRepositories: "o/r" });
    assert.deepEqual(attempt.result.results.map((r) => r.outcome), [outcome]);
    assert.deepEqual(github.state.writes, [{ enqueue: "PR_7", expectedHeadOid: SHA }]);
    assert.equal(attempt.core.calls.failed.length, outcome === "error" ? 1 : 0);
  }
});

test("an already queued or unapproved PR does not block the next eligible candidate", async () => {
  for (const waiting of [{ isInMergeQueue: true }, { reviewDecision: "REVIEW_REQUIRED" }]) {
    const github = twoEligible({ queuePull: (n) => n === 7 ? waiting : {} });
    const { result } = await merge(github, { queueRepositories: "o/r" });
    assert.deepEqual(result.results.map((r) => [r.where, r.outcome]), [["o/r#7", "skipped"], ["o/r#8", "queued"]]);
    assert.deepEqual(github.state.writes, [{ enqueue: "PR_8", expectedHeadOid: SHA }]);
  }
});

test("checks from different head SHAs cannot be combined across rollup pages", async () => {
  const github = twoEligible({
    checkPage: (cursor) => cursor ? { oid: OLD_SHA } : {
      statusCheckRollup: { contexts: { nodes: [CI], pageInfo: { hasNextPage: true, endCursor: "next" } } }
    }
  });
  const { result } = await merge(github, { queueRepositories: "o/r" });
  assert.ok(result.results.every((r) => r.outcome === "skipped" && /required checks/u.test(r.detail)));
  assert.deepEqual(github.state.writes, []);
});

test("incomplete or inaccessible rule discovery never authorizes a direct merge or per-PR auto-merge", async () => {
  for (const rulePage of [
    () => ({ data: [{}], headers: {} }),
    ({ page }) => {
      if (page === 1) return { data: [], headers: { link: '<more>; rel="next"' } };
      throw Object.assign(new Error("rules unavailable"), { status: 409 });
    }
  ]) {
    const github = twoEligible({ rulePage });
    const { result, core } = await merge(github);
    assert.equal(result.results[0].outcome, "error");
    assert.equal(core.calls.failed.length, 1);
    assert.deepEqual(github.state.writes, []);
    await assert.rejects(route(github), /rules/u);
    assert.deepEqual(github.state.writes, []);
  }
});

test("inaccessible effective queue state fails closed in both routing paths", async () => {
  const error = new Error("effective queue state unavailable");
  await assert.rejects(route(fakeGitHub({ queueConfigError: error })), /effective queue state unavailable/u);

  const github = fakeGitHub({
    rules: [QUEUE_RULES[1]],
    queueConfigError: error,
    comments: [appComment(1, SHA)]
  });
  const { result } = await merge(github, { queueRepositories: "o/r" });
  assert.equal(result.results[0].outcome, "error");
  assert.deepEqual(github.state.writes, []);
});

test("merge only skips a pull request that is not ready", async () => {
  const cases = {
    "no record": {},
    "a record for an older commit": { comments: [appComment(1, OLD_SHA)] },
    "a record written by a person": { comments: [appComment(1, SHA, "alice", "User")] },
    "a record written by another bot": { comments: [appComment(1, SHA, "other-app[bot]")] },
    "a marker edited without the signing key": {
      comments: [
        {
          ...appComment(1, OLD_SHA),
          body: buildMarker(SHA, "eligible", IDENTITY, "wrong secret")
        }
      ]
    },
    "a draft": { pulls: [pull({ draft: true })], comments: [appComment(1, SHA)] },
    "a hold label": { pulls: [pull({ labels: [{ name: "PR:Do-Not-Merge" }] })], comments: [appComment(1, SHA)] },
    "requested changes": {
      reviews: [{ state: "CHANGES_REQUESTED", author: { login: "alice" } }],
      comments: [appComment(1, SHA)]
    },
    "an open conversation": { threads: [{ isResolved: false }], comments: [appComment(1, SHA)] },
    "a human commit": {
      pulls: [pull({ commits: 2 })],
      commits: [botCommit(), botCommit({ author: { login: "alice" } })],
      comments: [appComment(1, SHA)]
    },
    "a human push": { activity: [{ after: SHA, actor: { login: "alice" } }], comments: [appComment(1, SHA)] }
  };
  for (const [name, setup] of Object.entries(cases)) {
    const github = fakeGitHub(setup);
    const { result, core } = await merge(github);
    assert.deepEqual(github.state.merges, [], name);
    assert.equal(result.results[0].outcome, "skipped", name);
    assert.deepEqual(core.calls.failed, [], name);
  }
});

test("merge explains a hold on the pull request, keeps the marker and clears the note once it is gone", async () => {
  const held = pull({ labels: [{ name: "PR:Do-Not-Merge" }] });
  const github = fakeGitHub({ pulls: [held], comments: [appComment(1, SHA)] });
  await merge(github);
  assert.deepEqual(sentences(github), ["Automatic merge is on hold: the pull request has the pr:do-not-merge label."]);
  assert.equal(markers(github).length, 1);
  assert.deepEqual(github.state.merges, []);

  github.state.writes.length = 0;
  await merge(github);
  assert.deepEqual(github.state.writes, []);

  held.labels = [];
  const { result } = await merge(github);
  assert.deepEqual(result.merged, ["o/r#7"]);
  assert.deepEqual(sentences(github), []);
  assert.equal(markers(github).length, 1);
});

test("merge explains the guard or review problem that stops it", async () => {
  const cases = [
    [{ pulls: [pull({ draft: true })] }, "the pull request is a draft"],
    [{ reviews: [{ state: "CHANGES_REQUESTED", author: { login: "alice" } }] }, "alice requested changes"],
    [{ threads: [{ isResolved: false }] }, "review conversations are unresolved"],
    [{ activity: [{ after: SHA, actor: { login: "alice" } }] }, "the head commit was pushed by alice"]
  ];
  for (const [setup, reason] of cases) {
    const github = fakeGitHub({ comments: [appComment(1, SHA)], ...setup });
    await merge(github);
    assert.deepEqual(sentences(github), [`Automatic merge is on hold: ${reason}.`], reason);
    assert.deepEqual(github.state.merges, [], reason);
  }
});

test("merge stays quiet about a missing record and dry runs, and a notice never authorizes", async () => {
  const cases = {
    "no record": { comments: [noticeComment(1, "major update")] },
    "an older record": { comments: [appComment(1, OLD_SHA)] },
    "a head that moved": {
      pulls: [pull({ head: { ...pull().head, sha: OLD_SHA } })],
      listedPulls: [pull()],
      comments: [appComment(1, SHA)]
    },
    "a hold in a dry run": { pulls: [pull({ labels: [{ name: "pr:do-not-merge" }] })], comments: [appComment(1, SHA)] }
  };
  for (const [name, setup] of Object.entries(cases)) {
    const github = fakeGitHub(setup);
    await merge(github, { dryRun: name === "a hold in a dry run" ? "true" : "false" });
    assert.deepEqual(github.state.writes, [], name);
    assert.deepEqual(github.state.merges, [], name);
  }
});

test("merge never touches pull requests that Dependabot did not open", async () => {
  const github = fakeGitHub({
    pulls: [pull({ user: { login: "alice", type: "User" } })],
    comments: [appComment(1, SHA)]
  });
  const { result } = await merge(github);
  assert.deepEqual(result.results, []);
  assert.deepEqual(github.state.merges, []);
});

test("merge says why GitHub refused it, in plain words and without repeating itself", async () => {
  const github = fakeGitHub({
    comments: [appComment(1, SHA)],
    mergeStatus: 405,
    mergeMessage: 'Required status check "build" is expected. See the ruleset.'
  });
  const { result, core } = await merge(github);
  assert.equal(result.results[0].outcome, "skipped");
  assert.deepEqual(core.calls.failed, []);
  assert.deepEqual(sentences(github), [
    "Automatic merge is on hold: GitHub refused the merge and said Required status check build is expected."
  ]);
  assert.equal(markers(github).length, 1);
  const attempt = { merge: 7, sha: SHA };
  assert.deepEqual(github.state.writes, [attempt, "create"]);

  await merge(github);
  assert.deepEqual(github.state.writes, [attempt, "create", attempt]);
});

test("merge does not invent a cause when GitHub gives none, and never leaks the raw error", async () => {
  for (const status of [405, 409, 422]) {
    const github = fakeGitHub({ comments: [appComment(1, SHA)], mergeStatus: status });
    await merge(github);
    assert.deepEqual(sentences(github), ["Automatic merge is on hold: GitHub has not allowed the merge yet."], status);
    assert.equal(github.state.comments.some((c) => /docs\.github\.com|resource/u.test(c.body)), false, status);
  }
});

test("merge turns a hold note into the refusal in place, and removes the note only after it merges", async () => {
  const held = pull({ labels: [{ name: "PR:Do-Not-Merge" }] });
  const github = fakeGitHub({
    pulls: [held],
    comments: [appComment(1, SHA)],
    mergeStatus: 405,
    mergeMessage: "Pull Request is not mergeable"
  });
  await merge(github);
  assert.deepEqual(sentences(github), ["Automatic merge is on hold: the pull request has the pr:do-not-merge label."]);
  const [{ id }] = github.state.comments.filter((c) => c.body.startsWith("<!-- dependabot-merge:notice -->"));

  held.labels = [];
  github.state.writes.length = 0;
  await merge(github);
  assert.deepEqual(github.state.writes, [{ merge: 7, sha: SHA }, "update"]);
  assert.deepEqual(sentences(github), [
    "Automatic merge is on hold: GitHub refused the merge and said Pull Request is not mergeable."
  ]);
  assert.equal(github.state.comments.find((c) => c.id === id).body.includes("refused"), true);
  assert.deepEqual(github.state.merges, []);

  github.state.refusal = null;
  github.state.writes.length = 0;
  const { result } = await merge(github);
  assert.deepEqual(result.merged, ["o/r#7"]);
  assert.deepEqual(github.state.writes, [{ merge: 7, sha: SHA }, "delete"]);
  assert.deepEqual(sentences(github), []);
  assert.equal(markers(github).length, 1);
});

test("merge reports a merge that happened even if its note cannot be removed", async () => {
  const github = fakeGitHub({ comments: [appComment(1, SHA), noticeComment(2, "major update")] });
  github.rest.issues.deleteComment = async () => {
    throw new Error("comment is locked");
  };
  const { result, core } = await merge(github);
  assert.deepEqual(result.merged, ["o/r#7"]);
  assert.match(result.results[0].detail, /could not be removed: comment is locked/u);
  assert.deepEqual(core.calls.failed, []);
});

test("merge uses the blocking rule that a ruleset refusal puts after its header", async () => {
  const github = fakeGitHub({
    comments: [appComment(1, SHA)],
    mergeStatus: 405,
    mergeMessage: 'Repository rule violations found\n\n- Required status check "build" is expected. See https://example.com.\n'
  });
  await merge(github);
  assert.deepEqual(sentences(github), [
    "Automatic merge is on hold: GitHub refused the merge and said Required status check build is expected."
  ]);

  const headerOnly = fakeGitHub({
    comments: [appComment(1, SHA)],
    mergeStatus: 405,
    mergeMessage: "Repository rule violations found"
  });
  await merge(headerOnly);
  assert.deepEqual(sentences(headerOnly), ["Automatic merge is on hold: GitHub has not allowed the merge yet."]);
});

test("merge drops a hold note that has no current record next to it, and keeps the manager's note", async () => {
  const hold = { ...noticeComment(2, ""), body: buildNotice(ON_HOLD, "the pull request is a draft") };
  const cases = {
    "no record": [hold, noticeComment(3, "major update")],
    "an older record": [appComment(1, OLD_SHA), hold, noticeComment(3, "major update")]
  };
  for (const [name, comments] of Object.entries(cases)) {
    const github = fakeGitHub({ comments });
    await merge(github);
    assert.deepEqual(sentences(github), ["Not eligible for automatic merge: major update."], name);
    assert.deepEqual(github.state.merges, [], name);
  }

  const dry = fakeGitHub({ comments: [hold] });
  await merge(dry, { dryRun: "true" });
  assert.deepEqual(dry.state.writes, []);
});

test("merge retries later when GitHub says checks are pending, failing or the branch is behind", async () => {
  for (const status of [405, 409, 422]) {
    const github = fakeGitHub({ comments: [appComment(1, SHA)], mergeStatus: status });
    const { result, core } = await merge(github);
    assert.equal(result.results[0].outcome, "skipped");
    assert.match(result.results[0].detail, /refused the merge/u);
    assert.deepEqual(core.calls.failed, []);
  }
});

test("merge rechecks current draft status and hold labels after fetching the pull request", async () => {
  for (const currentPull of [
    pull({ draft: true }),
    pull({ labels: [{ name: "PR:Do-Not-Merge" }] }),
    pull({ labels: [{ name: "PR:Needs-Author-Response" }] })
  ]) {
    const github = fakeGitHub({
      listedPulls: [pull()],
      pulls: [currentPull],
      comments: [appComment(1, SHA)]
    });
    const { result } = await merge(github);
    assert.equal(result.results[0].outcome, "skipped");
    assert.deepEqual(github.state.merges, []);
  }
});

test("merge fails the run on an unexpected API error but keeps going", async () => {
  const github = fakeGitHub({ comments: [appComment(1, SHA)], mergeStatus: 500 });
  const { result, core } = await merge(github);
  assert.equal(result.results[0].outcome, "error");
  assert.equal(core.calls.failed.length, 1);
});

test("merge does not merge in a dry run", async () => {
  const github = fakeGitHub({ comments: [appComment(1, SHA)] });
  const { result } = await merge(github, { dryRun: "true" });
  assert.deepEqual(result.merged, []);
  assert.match(result.results[0].detail, /GitHub merge readiness was not tested/u);
  assert.match(result.results[0].detail, /would merge with squash/u);
  assert.deepEqual(github.state.merges, []);
});

test("merge uses the merge method that the caller asks for", async () => {
  const github = fakeGitHub({ comments: [appComment(1, SHA)] });
  const { result } = await merge(github, { mergeMethod: "rebase" });
  assert.deepEqual(result.merged, ["o/r#7"]);
  assert.equal(github.state.merges[0].merge_method, "rebase");
  await assert.rejects(merge(fakeGitHub(), { mergeMethod: "other" }), /merge-method must be/u);
});

test("merge holds back only the labels that the caller lists", async () => {
  const labels = [{ name: "Needs-Review" }];
  const held = fakeGitHub({ pulls: [pull({ labels })], comments: [appComment(1, SHA)] });
  await merge(held, { holdLabels: "needs-review" });
  assert.deepEqual(held.state.merges, []);

  const free = fakeGitHub({ pulls: [pull({ labels })], comments: [appComment(1, SHA)] });
  await merge(free, { holdLabels: "" });
  assert.equal(free.state.merges.length, 1);
});

test("merge covers every listed repository and defaults to the current one", async () => {
  const github = fakeGitHub();
  await merge(github, { repositories: "o/r, o/other\no/r" });
  assert.deepEqual(github.state.listed, ["o/r", "o/other"]);

  const current = fakeGitHub();
  await merge(current, { repositories: "" });
  assert.deepEqual(current.state.listed, ["o/r"]);
});

test("merge records repository lookup failures and continues through the list", async () => {
  const github = fakeGitHub({
    comments: [appComment(1, SHA)],
    repoError: "bad",
    listError: "blocked"
  });
  const { result } = await merge(github, {
    repositories: "o/bad,o/blocked,o/r"
  });
  assert.deepEqual(github.state.listed, ["o/r"]);
  assert.deepEqual(
    result.results.map(({ where, outcome }) => [where, outcome]),
    [["o/bad", "error"], ["o/blocked", "error"], ["o/r#7", "merged"]]
  );
});

test("merge rejects a repository name without an owner", async () => {
  await assert.rejects(merge(fakeGitHub(), { repositories: "other" }), /owner\/repo/u);
});

test("an unknown mode is rejected", async () => {
  await assert.rejects(run({ github: {}, context: {}, core: {} }, { mode: "other" }), /mode must be/u);
});
