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

// Run with: node --test .github/actions/pr-status-labels/pr-status-labels.test.mjs

import assert from "node:assert/strict";
import { test } from "node:test";
import run, { resolveLabels, staleExemptLabels } from "./pr-status-labels.mjs";

function fakeCore() {
  const outputs = {};
  return { outputs, setOutput: (name, value) => (outputs[name] = value) };
}

test("stale exemptions default to do-not-merge and the review-waiting states", () => {
  assert.deepEqual(staleExemptLabels(resolveLabels("")), [
    "pr:do-not-merge",
    "pr:needs-reviewer",
    "pr:waiting-for-review"
  ]);
});

test("stale exemptions follow renames and keep the default do-not-merge name", () => {
  const labels = resolveLabels(
    JSON.stringify({
      states: {
        needsReviewer: "Needs Reviewer",
        waitingForReview: "in-review"
      },
      manual: { doNotMerge: "hold" }
    })
  );
  assert.deepEqual(staleExemptLabels(labels), [
    "hold",
    "pr:do-not-merge",
    "needs reviewer",
    "in-review"
  ]);
});

test("stale exemptions drop the default do-not-merge name when another label uses it", () => {
  const labels = resolveLabels(
    JSON.stringify({
      states: { waitingForReview: "pr:do-not-merge" },
      manual: { doNotMerge: "hold" }
    })
  );
  assert.deepEqual(staleExemptLabels(labels), [
    "hold",
    "pr:needs-reviewer",
    "pr:do-not-merge"
  ]);
});

test("stale exemptions reject a label name with a comma", () => {
  for (const override of [
    { states: { needsReviewer: "needs,reviewer" } },
    { states: { waitingForReview: "waiting,review" } },
    { manual: { doNotMerge: "do,not,merge" } }
  ]) {
    const labels = resolveLabels(JSON.stringify(override));
    assert.throws(() => staleExemptLabels(labels), /contains a comma/);
  }
});

test("stale-exemptions mode sets only label outputs and makes no API calls", async () => {
  const core = fakeCore();
  await run(
    { github: {}, context: { eventName: "schedule", payload: {} }, core },
    {
      mode: "stale-exemptions",
      labels: JSON.stringify({ states: { waitingForReview: "in-review" } })
    }
  );
  assert.equal(
    core.outputs["stale-exempt-labels"],
    "pr:do-not-merge,pr:needs-reviewer,in-review"
  );
  assert.equal(
    JSON.parse(core.outputs.labels).states.waitingForReview,
    "in-review"
  );
  assert.deepEqual(Object.keys(core.outputs).sort(), [
    "labels",
    "stale-exempt-labels"
  ]);
});
