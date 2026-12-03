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

const OPINIONATED_REVIEWS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        baseRefOid
        headRefOid
        latestOpinionatedReviews(first: 100, after: $cursor) {
          nodes {
            state
            author {
              __typename
              login
            }
            authorCanPushToRepository
            commit {
              oid
            }
            onBehalfOf(first: 100) {
              totalCount
              nodes {
                slug
                organization {
                  login
                }
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
`;

function sharedCodeOwnerTeams(contents, owner) {
  const prefix = `@${owner.toLowerCase()}/`;
  let shared = null;
  for (const rawLine of contents.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const [, ...owners] = line.split(/\s+/u);
    const teams = new Set(
      owners
        .map((name) => name.toLowerCase())
        .filter(
          (name) => name.startsWith(prefix) && name.length > prefix.length
        )
        .map((name) => name.slice(prefix.length))
    );
    // A team on every rule owns every changed path, regardless of rule precedence.
    shared =
      shared === null ? teams : (
        new Set([...shared].filter((team) => teams.has(team)))
      );
    if (shared.size === 0) {
      break;
    }
  }
  return shared ?? new Set();
}

export async function inferRulesetReviewDecision(
  github,
  core,
  owner,
  repo,
  number,
  pull
) {
  if (
    !pull.baseRefName ||
    !pull.baseRefOid ||
    !pull.headRefOid ||
    !pull.baseRef
  ) {
    throw new Error(`Cannot determine the base or head commit for #${number}`);
  }
  if (pull.baseRef.branchProtectionRule) {
    return null;
  }

  const rules = await github.paginate(
    "GET /repos/{owner}/{repo}/rules/branches/{branch}",
    { owner, repo, branch: pull.baseRefName, per_page: 100 }
  );
  const reviewRules = rules.filter((rule) => rule.type === "pull_request");
  if (reviewRules.length === 0) {
    return null;
  }

  let requiredCount = 0;
  let codeOwnerRequired = false;
  let lastPushApprovalRequired = false;
  for (const rule of reviewRules) {
    const parameters = rule.parameters;
    if (
      !Number.isSafeInteger(parameters?.required_approving_review_count) ||
      parameters.required_approving_review_count < 0 ||
      typeof parameters.require_code_owner_review !== "boolean" ||
      typeof parameters.require_last_push_approval !== "boolean" ||
      !Array.isArray(parameters.required_reviewers)
    ) {
      throw new Error(`Invalid review ruleset for #${number}`);
    }
    if (parameters.required_reviewers.length > 0) {
      core.info(`#${number}: cannot infer specifically required team reviews`);
      return null;
    }
    if (
      parameters.require_extra_approval_for_unattributed_changes &&
      pull.author?.__typename !== "User"
    ) {
      core.info(`#${number}: cannot infer approvals for an unattributed PR`);
      return null;
    }
    requiredCount = Math.max(
      requiredCount,
      parameters.required_approving_review_count
    );
    codeOwnerRequired ||= parameters.require_code_owner_review;
    lastPushApprovalRequired ||= parameters.require_last_push_approval;
  }

  const reviews = [];
  const cursors = new Set();
  let cursor = null;
  do {
    const result = await github.graphql(OPINIONATED_REVIEWS_QUERY, {
      owner,
      repo,
      number,
      cursor
    });
    const reviewedPull = result.repository?.pullRequest;
    if (
      !reviewedPull ||
      reviewedPull.baseRefOid !== pull.baseRefOid ||
      reviewedPull.headRefOid !== pull.headRefOid
    ) {
      throw new Error(
        `The base or head commit changed while reviewing #${number}`
      );
    }
    const page = reviewedPull.latestOpinionatedReviews;
    if (!page || !Array.isArray(page.nodes) || !page.pageInfo) {
      throw new Error(`Invalid review response for #${number}`);
    }
    reviews.push(...page.nodes);
    if (
      page.pageInfo.hasNextPage &&
      (!page.pageInfo.endCursor || cursors.has(page.pageInfo.endCursor))
    ) {
      throw new Error(`Missing or repeated review cursor for #${number}`);
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    cursors.add(cursor);
  } while (cursor);

  if (
    reviews.some(
      (review) =>
        review.state === "CHANGES_REQUESTED" &&
        review.authorCanPushToRepository
    )
  ) {
    return "CHANGES_REQUESTED";
  }

  if (lastPushApprovalRequired) {
    core.info(
      `#${number}: cannot verify approval by someone other than the last pusher`
    );
    return null;
  }

  const approvals = reviews.filter(
    (review) =>
      review.state === "APPROVED" &&
      review.author?.__typename === "User" &&
      review.authorCanPushToRepository &&
      review.author.login.toLowerCase() !== pull.author?.login?.toLowerCase() &&
      review.commit?.oid === pull.headRefOid
  );
  if (
    new Set(approvals.map((review) => review.author.login.toLowerCase())).size <
    Math.max(requiredCount, Number(codeOwnerRequired), 1)
  ) {
    return null;
  }

  if (codeOwnerRequired) {
    let file;
    try {
      ({ data: file } = await github.rest.repos.getContent({
        owner,
        repo,
        path: ".github/CODEOWNERS",
        ref: pull.baseRefOid
      }));
    } catch (error) {
      if (error.status !== 404) {
        throw error;
      }
      core.info(`#${number}: cannot verify CODEOWNERS on the base branch`);
      return null;
    }
    if (
      Array.isArray(file) ||
      file?.type !== "file" ||
      file.encoding !== "base64" ||
      typeof file.content !== "string"
    ) {
      throw new Error(`Invalid CODEOWNERS response for #${number}`);
    }
    const teams = sharedCodeOwnerTeams(
      Buffer.from(file.content, "base64").toString("utf8"),
      owner
    );
    if (
      teams.size === 0 ||
      !approvals.some((review) => {
        const represented = review.onBehalfOf;
        if (
          !represented ||
          represented.totalCount !== represented.nodes?.length
        ) {
          throw new Error(`Incomplete review team attribution for #${number}`);
        }
        return represented.nodes.some(
          (team) =>
            team.organization?.login?.toLowerCase() === owner.toLowerCase() &&
            teams.has(team.slug?.toLowerCase())
        );
      })
    ) {
      core.info(`#${number}: cannot verify a current CODEOWNER approval`);
      return null;
    }
  }

  core.info(`#${number}: inferred approval from current ruleset and reviews`);
  return "APPROVED";
}
