import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const workflow = readFileSync(
  new URL("../__dependency-review.yml", import.meta.url),
  "utf8"
);
const script = workflow
  .match(/        run: \|\r?\n([\s\S]*?)\r?\n\r?\n      - name: Checkout/)[1]
  .split(/\r?\n/)
  .map((line) => line.replace(/^ {10}/, ""))
  .join("\n");
const shellPath = (value) => value.replaceAll("\\", "/");

function run({
  privateRepo = "true",
  code = 403,
  body = '{"message":"Forbidden"}',
  headers = "",
  curlStatus = 0
}) {
  const dir = mkdtempSync(join(tmpdir(), "dependency-review-test-"));
  const output = join(dir, "output");
  const summary = join(dir, "summary");
  try {
    const file = join(dir, "preflight.sh");
    writeFileSync(
      file,
      `curl() {
  while [[ "$#" -gt 0 ]]; do
    case "$1" in
      --output) printf '%s' "$MOCK_BODY" > "$2"; shift ;;
      --dump-header) printf '%s' "$MOCK_HEADERS" > "$2"; shift ;;
    esac
    shift
  done
  printf '%s' "$MOCK_CODE"
  return "$MOCK_CURL_STATUS"
}
${script}
`
    );
    const result = spawnSync(
      "bash",
      ["--noprofile", "--norc", "-eo", "pipefail", shellPath(file)],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          MOCK_CODE: String(code),
          MOCK_BODY: body,
          MOCK_HEADERS: headers,
          MOCK_CURL_STATUS: String(curlStatus),
          REPOSITORY_PRIVATE: privateRepo,
          GH_TOKEN: "test-placeholder",
          GITHUB_API_URL: "https://api.example.invalid",
          GITHUB_REPOSITORY: "test/repo",
          BASE_SHA: "a".repeat(40),
          HEAD_SHA: "b".repeat(40),
          RUNNER_TEMP: shellPath(dir),
          GITHUB_OUTPUT: shellPath(output),
          GITHUB_STEP_SUMMARY: shellPath(summary)
        }
      }
    );
    assert.ifError(result.error);
    return {
      ...result,
      output: existsSync(output) ? readFileSync(output, "utf8") : "",
      summary: existsSync(summary) ? readFileSync(summary, "utf8") : ""
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("private repository plus non-rate-limit 403 skips with a notice and summary", () => {
  const result = run({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "supported=false\n");
  assert.match(result.stdout, /::notice title=Dependency review skipped::/);
  assert.match(result.summary, /skipped by policy: this private repository/);
});

for (const [name, options] of [
  ["public repository plus 403", { privateRepo: "false" }],
  ["unknown visibility plus 403", { privateRepo: "" }],
  ["private repository plus 401", { code: 401 }],
  ["private repository plus 404", { code: 404 }],
  ["private repository plus 500", { code: 500 }],
  ["private repository plus 429", { code: 429 }],
  [
    "primary rate-limit message",
    { body: '{"message":"API rate limit exceeded for installation ID 123."}' }
  ],
  [
    "secondary rate-limit message",
    { body: '{"message":"You have exceeded a secondary rate limit."}' }
  ],
  [
    "abuse-detection message",
    { body: '{"message":"You have triggered an abuse detection mechanism."}' }
  ],
  ["exhausted rate-limit header", { headers: "X-RateLimit-Remaining: 0\r\n" }],
  ["retry-after header", { headers: "retry-after: 60\r\n" }],
  ["transport failure", { code: "000", curlStatus: 6 }],
  ["partial 403 transfer", { curlStatus: 18 }]
]) {
  test(`${name} fails without a passing skip`, () => {
    const result = run(options);
    assert.notEqual(result.status, 0, result.stdout);
    assert.doesNotMatch(result.output, /supported=false/);
    assert.equal(result.summary, "");
  });
}

test("successful comparison proceeds to review even with vulnerability findings", () => {
  const result = run({
    code: 200,
    body: '[{"change_type":"added","vulnerabilities":[{"severity":"critical"}]}]'
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.output, "supported=true\n");
  assert.equal(result.summary, "");
});
