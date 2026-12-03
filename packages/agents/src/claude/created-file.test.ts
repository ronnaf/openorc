import { describe, expect, it } from "vitest";
import { claudeCreatedFile } from "./created-file.js";

describe("claudeCreatedFile", () => {
  it("reads the path of a file Write created, with or without its note", () => {
    expect(claudeCreatedFile("File created successfully at: /a/x.md")).toBe("/a/x.md");
    expect(claudeCreatedFile("File created successfully at: /a/b c/notes (v2).md (file state is current in your context — no need to Read it back)")).toBe("/a/b c/notes (v2).md");
  });

  it("reads nothing from a file Write only changed", () => {
    expect(claudeCreatedFile("The file /a/x.ts has been updated successfully.")).toBeNull();
  });
});
