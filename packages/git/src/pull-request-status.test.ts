import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mergePullRequest, pullRequestChecks, pullRequestStatus } from "./pull-request-status.js";

describe("pullRequestChecks", () => {
  it("counts runs and statuses, naming the failed ones and counting the ones still going", () => {
    const rollup = [
      { __typename: "CheckRun", name: "Typecheck", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "CheckRun", name: "Tests", status: "IN_PROGRESS", conclusion: "" },
      { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", name: "Docs", status: "COMPLETED", conclusion: "SKIPPED" },
      { __typename: "StatusContext", context: "deploy/preview", state: "PENDING" },
      { __typename: "StatusContext", context: "security/scan", state: "ERROR" },
    ];
    expect(pullRequestChecks(rollup)).toEqual({ total: 6, failed: ["Typecheck", "security/scan"], running: 2 });
  });

  it("reads a pull request without checks as none", () => {
    expect(pullRequestChecks(null)).toEqual({ total: 0, failed: [], running: 0 });
  });
});

describe("merging the commit the person saw", () => {
  const SEEN = "a".repeat(40);
  const PUSHED = "b".repeat(40);
  const url = "https://github.com/acme/app/pull/7";
  let bin: string;
  let path0: string | undefined;

  /** A gh whose pull request's head is `PUSHED`, and which merges only that head, as GitHub does with an expected head. */
  beforeAll(async () => {
    bin = await mkdtemp(path.join(os.tmpdir(), "pull-merge-gh-"));
    await writeFile(
      path.join(bin, "gh"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${bin}/calls"`,
        'case "$1 $2" in',
        `  "pr view") echo '{"number":7,"title":"Add retries","url":"${url}","state":"OPEN","isDraft":false,"reviewDecision":"","statusCheckRollup":[],"autoMergeRequest":null,"headRefOid":"${PUSHED}"}' ;;`,
        `  "repo view") echo '{"viewerDefaultMergeMethod":"SQUASH"}' ;;`,
        `  "pr merge") case "$*" in *"--match-head-commit ${PUSHED}"*) ;; *) echo "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)" >&2; exit 1 ;; esac ;;`,
        "esac",
      ].join("\n"),
    );
    await chmod(path.join(bin, "gh"), 0o755);
    path0 = process.env.PATH;
    process.env.PATH = `${bin}:${path0}`;
  });
  afterAll(async () => {
    process.env.PATH = path0;
    await rm(bin, { recursive: true, force: true });
  });

  it("reads the head GitHub has, and merges only that commit", async () => {
    expect(await pullRequestStatus(bin, url)).toMatchObject({ number: 7, headSha: PUSHED });
    await mergePullRequest(bin, url, PUSHED);
    expect(await readFile(path.join(bin, "calls"), "utf8")).toContain(`pr merge ${url} --auto --squash --match-head-commit ${PUSHED}`);
  });

  it("refuses plainly when commits were pushed since", async () => {
    await expect(mergePullRequest(bin, url, SEEN)).rejects.toThrow("New commits were pushed to this pull request since you looked. Look at them, then merge again.");
  });
});
