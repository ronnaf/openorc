import { expect, it } from "vitest";
import { turnStatus, turnStatusWords } from "./turn-model.js";
import { workDuration } from "./work-transcript.js";

it("leads with where a turn stands, then how long it took", () => {
  expect(turnStatusWords({ kind: "working", elapsed: 12_000 })).toBe("Working 12s");
  expect(turnStatusWords({ kind: "working" })).toBe("Working");
  expect(turnStatusWords({ kind: "writing", elapsed: 12_000 })).toBe("Writing");
  expect(turnStatusWords({ kind: "done", elapsed: 72_000 })).toBe("Done in 1m 12s");
  expect(turnStatusWords({ kind: "done" })).toBe("");
  expect(turnStatusWords({ kind: "failed", elapsed: 12_000 })).toBe("Stopped on an error");
  expect(turnStatusWords({ kind: "stopped" })).toBe("Stopped");
});

it("says a turn that stopped at a usage limit or parked on a question worked, not that it is done", () => {
  const words = (outcome: string) => turnStatusWords(turnStatus({ live: false, writing: false, outcome, startedAt: 0, durationMs: 41_000 }, 0));
  expect(["success", "limited", "parked", "cancelled"].map(words)).toEqual(["Done in 41s", "Worked for 41s", "Worked for 41s", "Stopped after 41s"]);
});

it("says how long work took in its two largest units, leaving off an empty second one", () => {
  expect([0, 999, 45_000, 60_000, 72_000, 3_600_000, 7_500_000, 86_400_000, 1_979_700_000].map(workDuration)).toEqual(["0s", "0s", "45s", "1m", "1m 12s", "1h", "2h 5m", "1d", "22d 21h"]);
});
