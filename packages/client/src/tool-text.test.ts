import { expect, it } from "vitest";
import { gitStatus, numberedCode } from "./tool-text.js";

it("takes only what is wholly numbered code or wholly git status", () => {
  expect(numberedCode("<system-reminder>The file is empty.</system-reminder>")).toBeNull();
  expect(numberedCode("1\ta\nnot numbered")).toBeNull();
  expect(gitStatus("## main...origin/main\n M a.ts")).toEqual([{ path: "a.ts", status: "modified" }]);
  expect(gitStatus(" M a.ts\nnothing to commit")).toBeNull();
});
