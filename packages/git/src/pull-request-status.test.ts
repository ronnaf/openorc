import { describe, expect, it } from "vitest";
import { pullRequestChecks } from "./pull-request-status.js";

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
