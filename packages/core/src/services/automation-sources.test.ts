import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { liveAutomationSources, pullsFrom, runCheck, shellLaunch } from "./automation-sources.js";

const listed = (checks: unknown[], more: Record<string, unknown> = {}) =>
  JSON.stringify([
    {
      number: 7,
      title: "Ship the header",
      url: "https://github.com/studio/app/pull/7",
      headRefName: "header",
      headRefOid: "abc1234",
      author: { login: "mira" },
      statusCheckRollup: checks,
      ...more,
    },
  ]);
const run = (name: string, status: string, conclusion: string | null, completedAt?: string) => ({ __typename: "CheckRun", name, status, conclusion, completedAt });
const status = (context: string, state: string, startedAt?: string) => ({ __typename: "StatusContext", context, state, startedAt });

it("reads a pull request's failed checks by name, of both kinds GitHub lists, once every check has finished", () => {
  expect(pullsFrom(listed([run("Lint", "COMPLETED", "FAILURE"), run("Build", "COMPLETED", "SUCCESS"), run("Docs", "COMPLETED", "SKIPPED"), status("deploy/preview", "ERROR")]))).toEqual([
    {
      number: 7,
      title: "Ship the header",
      url: "https://github.com/studio/app/pull/7",
      branch: "header",
      sha: "abc1234",
      author: "mira",
      failed: ["Lint", "deploy/preview"],
      settled: true,
      createdAt: 0,
      mergedAt: null,
      checkedAt: null,
    },
  ]);
});

it("holds a pull request unsettled while a check of either kind is still running", () => {
  expect(pullsFrom(listed([run("Lint", "COMPLETED", "FAILURE"), run("Build", "IN_PROGRESS", null)]))[0]).toMatchObject({ failed: ["Lint"], settled: false });
  expect(pullsFrom(listed([status("deploy/preview", "PENDING")]))[0]).toMatchObject({ failed: [], settled: false });
});

it("takes a pull request with no checks as settled with none failed, and leaves out what is not a pull request", () => {
  expect(pullsFrom(listed([]))[0]).toMatchObject({ failed: [], settled: true });
  expect(pullsFrom(JSON.stringify([{ title: "No number" }, { number: 3, url: "https://github.com/studio/app/pull/3" }]))).toMatchObject([
    { number: 3, title: "", author: "", failed: [], settled: true },
  ]);
});

it("tells when a pull request was opened and merged, and when the last check on its newest commit finished", () => {
  const checks = [run("Lint", "COMPLETED", "FAILURE", "2026-12-11T13:21:15Z"), run("Build", "COMPLETED", "SUCCESS", "2026-12-11T13:21:44Z"), status("deploy/preview", "ERROR", "2026-12-11T13:20:00Z")];
  expect(pullsFrom(listed(checks, { createdAt: "2026-12-10T15:38:56Z", mergedAt: "2026-12-13T23:47:43Z" }))[0]).toMatchObject({
    createdAt: Date.UTC(2026, 11, 10, 15, 38, 56),
    mergedAt: Date.UTC(2026, 11, 13, 23, 47, 43),
    checkedAt: Date.UTC(2026, 11, 11, 13, 21, 44),
  });
  // gh prints a check still running as finishing in the year 1.
  expect(pullsFrom(listed([run("Build", "IN_PROGRESS", null, "0001-01-01T00:00:00Z")], { mergedAt: null }))[0]).toMatchObject({ mergedAt: null, checkedAt: null });
});

it("runs a check in a login bash, told when its automation was switched on", async () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "openorc-check-"));
  try {
    expect(await runCheck(shellLaunch('printf "%s\\n" "$OPENORC_SINCE" "$PWD"'), folder, Date.UTC(2026, 11, 14, 9, 32, 5, 123))).toEqual([
      "2026-12-14T09:32:05Z",
      expect.stringContaining(path.basename(folder)),
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it("says GitHub's pull requests could not be read because gh is not installed, not that it ran out of time", async () => {
  const empty = mkdtempSync(path.join(os.tmpdir(), "openorc-no-gh-"));
  const kept = process.env["PATH"];
  process.env["PATH"] = empty;
  try {
    await expect(liveAutomationSources.pulls(empty, "open")).rejects.toThrow("GitHub's pull requests could not be read: gh is not installed.");
  } finally {
    process.env["PATH"] = kept;
    rmSync(empty, { recursive: true, force: true });
  }
});

it("says a check whose shell does not start could not start, not that it ran out of time", async () => {
  await expect(runCheck({ file: "/no/such/shell", args: [], options: {} }, os.tmpdir(), 0)).rejects.toThrow("Its check could not start: spawn /no/such/shell ENOENT");
});

it("says a project's folder is missing, not that gh or the shell is", async () => {
  const gone = path.join(os.tmpdir(), "openorc-sources-no-such-project");
  await expect(liveAutomationSources.pulls(gone, "open")).rejects.toThrow(`The project's folder is missing: ${gone}`);
  await expect(liveAutomationSources.check(gone, "echo found", 0)).rejects.toThrow(`The project's folder is missing: ${gone}`);
});

it("runs a command in cmd.exe on Windows, which reads the line as written, and in a login bash elsewhere", () => {
  expect(shellLaunch('gh issue list --search "created:>=%OPENORC_SINCE%"', "win32", "C:\\Windows\\System32\\cmd.exe")).toEqual({
    file: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/s", "/c", '"gh issue list --search "created:>=%OPENORC_SINCE%""'],
    options: { windowsHide: true, windowsVerbatimArguments: true },
  });
  expect(shellLaunch("gh issue list", "win32", undefined).file).toBe("cmd.exe");
  expect(shellLaunch("gh issue list", "darwin")).toEqual({ file: "/bin/bash", args: ["-lc", "gh issue list"], options: {} });
});
