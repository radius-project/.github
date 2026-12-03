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

export const MERGE_QUEUE_HEADERS = Object.freeze({ "GraphQL-Features": "merge_queue" });

const REQUIRED_CHECKS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                contexts(first: 100, after: $cursor) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                      isRequired(pullRequestNumber: $number)
                      checkSuite { app { databaseId } }
                    }
                    ... on StatusContext {
                      context
                      state
                      isRequired(pullRequestNumber: $number)
                      creator {
                        __typename
                        ... on Bot { login }
                      }
                    }
                  }
                  pageInfo { hasNextPage endCursor }
                }
              }
            }
          }
        }
      }
    }
  }
`;

function requiredCheck(context, appId) {
  if (typeof context !== "string" || context.length === 0) {
    throw new Error("A required status check has no context name");
  }
  if (appId != null && appId !== -1 && (!Number.isSafeInteger(appId) || appId <= 0)) {
    throw new Error(`Invalid integration ID for required check ${context}`);
  }
  return { context, appId: appId > 0 ? appId : null };
}

async function observedRequiredCheck(node, resolveStatusAppId) {
  if (node.__typename === "CheckRun") {
    return {
      ...requiredCheck(node.name, node.checkSuite?.app?.databaseId),
      required: node.isRequired,
      passed: node.status === "COMPLETED" && ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(node.conclusion)
    };
  }
  if (node.__typename === "StatusContext") {
    return {
      ...requiredCheck(node.context, await resolveStatusAppId(node.creator)),
      required: node.isRequired,
      passed: node.state === "SUCCESS"
    };
  }
  throw new Error(`Unsupported status-check context: ${node.__typename}`);
}

export async function hasPassingRequiredChecks(github, owner, repo, number, pull, rules, expectedSha) {
  if (!pull.baseRefName || !pull.baseRef) {
    throw new Error(`Cannot determine the base branch for #${number}`);
  }
  rules ??= await github.paginate("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
    owner, repo, branch: pull.baseRefName, per_page: 100
  });
  const required = [];
  for (const rule of rules) {
    if (rule.type !== "required_status_checks") {
      continue;
    }
    const checks = rule.parameters?.required_status_checks;
    if (!Array.isArray(checks)) {
      throw new Error("A required-status-check rule has no check list");
    }
    required.push(...checks.map((check) => requiredCheck(check.context, check.integration_id)));
  }
  const protection = pull.baseRef.branchProtectionRule;
  const classicChecks = protection?.requiredStatusChecks ?? [];
  if (classicChecks.length > 0) {
    required.push(...classicChecks.map((check) => requiredCheck(check.context, check.app?.databaseId)));
  } else {
    required.push(...(protection?.requiredStatusCheckContexts ?? []).map((context) => requiredCheck(context, null)));
  }

  const observed = [];
  const statusAppIds = new Map();
  const resolveStatusAppId = async (creator) => {
    if (creator?.__typename !== "Bot" || !creator.login?.endsWith("[bot]")) {
      return null;
    }
    const slug = creator.login.slice(0, -5);
    if (!statusAppIds.has(slug)) {
      try {
        const { data: app } = await github.rest.apps.getBySlug({ app_slug: slug });
        statusAppIds.set(slug, app.id);
      } catch (error) {
        if (error.status !== 404) {
          throw error;
        }
        statusAppIds.set(slug, null);
      }
    }
    return statusAppIds.get(slug);
  };
  const cursors = new Set();
  let cursor = null;
  do {
    const result = await github.graphql(REQUIRED_CHECKS_QUERY, {
      owner, repo, number, cursor, headers: MERGE_QUEUE_HEADERS
    });
    const commit = result.repository?.pullRequest?.commits?.nodes?.[0]?.commit;
    if (!commit) {
      throw new Error(`Cannot find the head commit for #${number}`);
    }
    if (expectedSha && commit.oid !== expectedSha) {
      return false;
    }
    if (!commit.statusCheckRollup) {
      return cursor === null && required.length === 0;
    }
    const page = commit.statusCheckRollup.contexts;
    if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean") {
      throw new Error(`Invalid status-check response for #${number}`);
    }
    observed.push(
      ...(await Promise.all(
        page.nodes
          .filter((node) => node.isRequired)
          .map((node) => observedRequiredCheck(node, resolveStatusAppId))
      ))
    );
    if (page.pageInfo.hasNextPage && (!page.pageInfo.endCursor || cursors.has(page.pageInfo.endCursor))) {
      throw new Error(`Missing or repeated status-check cursor for #${number}`);
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    cursors.add(cursor);
  } while (cursor);

  const matches = (expected, check) =>
    expected.context === check.context && (expected.appId == null || expected.appId === check.appId);
  return observed.every((check) => check.passed && required.some((item) => matches(item, check))) &&
    required.every((item) => observed.some((check) => matches(item, check)));
}
