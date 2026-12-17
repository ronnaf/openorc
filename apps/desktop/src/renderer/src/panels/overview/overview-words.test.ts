import type { ThreadPullRequest } from "@openorc/protocol";
import { describe, expect, it } from "vitest";
import { elapsed, pullRequestMoves, pullRequestWords } from "./overview-words";

const pull = (patch: Partial<ThreadPullRequest> = {}): ThreadPullRequest => ({
  number: 128,
  title: "Make the first five minutes calmer",
  url: "https://github.com/acme/studio/pull/128",
  state: "open",
  isDraft: false,
  reviewDecision: null,
  checks: { total: 6, failed: [], running: 0 },
  autoMerge: false,
  headSha: "c".repeat(40),
  ...patch,
});

describe("pullRequestMoves", () => {
  it("leads with the failed checks, then leaving draft", () => {
    expect(pullRequestMoves(pull({ isDraft: true, checks: { total: 6, failed: ["lint"], running: 0 } }))).toEqual(["fix", "ready"]);
  });

  it("offers the merge only once every check has passed, and not twice", () => {
    expect(pullRequestMoves(pull())).toEqual(["merge"]);
    expect(pullRequestMoves(pull({ checks: { total: 0, failed: [], running: 0 } }))).toEqual(["merge"]);
    expect(pullRequestMoves(pull({ checks: { total: 6, failed: [], running: 2 } }))).toEqual([]);
    expect(pullRequestMoves(pull({ checks: { total: 6, failed: ["lint"], running: 1 } }))).toEqual(["fix"]);
    expect(pullRequestMoves(pull({ autoMerge: true }))).toEqual([]);
  });

  it("offers nothing on a pull request that is merged or closed", () => {
    expect(pullRequestMoves(pull({ state: "merged", checks: { total: 6, failed: ["lint"], running: 0 } }))).toEqual([]);
    expect(pullRequestMoves(pull({ state: "closed", isDraft: true }))).toEqual([]);
  });
});

describe("pullRequestWords", () => {
  it("says a draft's failing checks and that no one reviewed it", () => {
    expect(pullRequestWords(pull({ isDraft: true, checks: { total: 6, failed: ["lint"], running: 2 } }))).toEqual({
      state: "Draft",
      checks: { words: "1 of 6 checks failing", failing: true },
      review: "No review yet",
    });
  });

  it("counts running checks, then the ones that passed", () => {
    expect(pullRequestWords(pull({ checks: { total: 6, failed: [], running: 2 } })).checks).toEqual({ words: "2 of 6 checks running", failing: false });
    expect(pullRequestWords(pull()).checks).toEqual({ words: "6 checks passed", failing: false });
    expect(pullRequestWords(pull({ checks: { total: 1, failed: [], running: 0 } })).checks).toEqual({ words: "Check passed", failing: false });
    expect(pullRequestWords(pull({ checks: { total: 0, failed: [], running: 0 } })).checks).toBeNull();
  });

  it("says the review's decision, and the merge it waits for in its place", () => {
    expect(pullRequestWords(pull({ reviewDecision: "changes_requested" })).review).toBe("Changes requested");
    expect(pullRequestWords(pull({ reviewDecision: "approved", autoMerge: true })).review).toBe("Merges when ready");
  });

  it("says only that a merged one is merged", () => {
    expect(pullRequestWords(pull({ state: "merged", reviewDecision: "approved" }))).toEqual({ state: "Merged", checks: null, review: null });
  });
});

describe("elapsed", () => {
  it("uses the largest whole unit", () => {
    const now = 1_000_000_000;
    expect(elapsed(now - 40_000, now)).toBe("40s");
    expect(elapsed(now - 12 * 60_000 - 30_000, now)).toBe("12m");
    expect(elapsed(now - 3 * 3600_000, now)).toBe("3h");
    expect(elapsed(now - 2 * 86_400_000, now)).toBe("2d");
    expect(elapsed(now + 5000, now)).toBe("0s");
  });
});
