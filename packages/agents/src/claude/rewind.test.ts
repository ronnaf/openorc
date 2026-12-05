import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { claudeCutPoint, claudeMessageUuid } from "./rewind.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * A session file shaped like the ones Claude Code 2.1 writes: bookkeeping lines without a uuid, attachment and hook
 * lines between each user line and its reply, and a compaction that restarts the chain at a boundary.
 */
class Session {
  readonly lines: Record<string, unknown>[] = [{ type: "session-owner" }];
  private parent: string | null = null;
  private count = 0;

  private add(line: Record<string, unknown>, parent = this.parent): string {
    const uuid = `line-${++this.count}`;
    this.lines.push({ ...line, uuid, parentUuid: parent });
    this.parent = uuid;
    return uuid;
  }

  user(text: string, uuid?: string): string {
    const id = this.add({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
    if (uuid) {
      this.lines.at(-1)!["uuid"] = uuid;
      this.parent = uuid;
    }
    this.add({ type: "attachment" });
    this.lines.push({ type: "last-prompt" });
    return uuid ?? id;
  }

  reply(text: string): string {
    const id = this.add({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
    this.add({ type: "system", subtype: "stop_hook_summary" });
    return id;
  }

  /** Claude's summary quotes the user's messages word for word. */
  compact(quoted = ""): string {
    const previous = this.parent;
    this.add({ type: "system", subtype: "compact_boundary", logicalParentUuid: previous }, null);
    this.add({ type: "user", isCompactSummary: true, message: { role: "user", content: `This session is being continued from a previous conversation. ${quoted}` } });
    this.add({ type: "user", message: { role: "user", content: "<command-name>/compact</command-name>" } });
    const stdout = this.add({ type: "user", message: { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>" } });
    this.add({ type: "attachment" });
    return stdout;
  }

  /** A subagent's lines, which hang off the main chain without belonging to it. */
  sidechain(): void {
    this.lines.push({ type: "assistant", uuid: "side-1", parentUuid: null, isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "Subagent" }] } });
  }

  write(sessionId: string): string {
    const folder = mkdtempSync(path.join(tmpdir(), "claude-rewind-"));
    folders.push(folder);
    const project = path.join(folder, "projects", "-Users-me-app");
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(project, `${sessionId}.jsonl`), `${this.lines.map((line) => JSON.stringify(line)).join("\n")}\n{"type":"assist`);
    return folder;
  }
}

describe("claudeMessageUuid", () => {
  it("names each OpenOrc message with its own stable uuid", () => {
    expect(claudeMessageUuid("user-1")).toBe(claudeMessageUuid("user-1"));
    expect(claudeMessageUuid("user-1")).not.toBe(claudeMessageUuid("user-2"));
    expect(claudeMessageUuid("user-1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("claudeCutPoint", () => {
  it("cuts at the reply before the message, found by the uuid OpenOrc gave it", async () => {
    const session = new Session();
    session.user("Remember APPLE", claudeMessageUuid("m1"));
    const appleReply = session.reply("OK");
    session.user("Remember BANANA", claudeMessageUuid("m2"));
    session.reply("OK");
    session.user("Remember CHERRY", claudeMessageUuid("m3"));
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m2", text: "Remember BANANA" })).resolves.toEqual({ at: appleReply });
  });

  it("starts a fresh session for the conversation's first message", async () => {
    const session = new Session();
    session.user("Remember APPLE", claudeMessageUuid("m1"));
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m1", text: "Remember APPLE" })).resolves.toEqual({ fresh: true });
  });

  it("finds a message sent before OpenOrc named its messages by its text", async () => {
    const session = new Session();
    session.user("Remember APPLE");
    const appleReply = session.reply("OK");
    session.user("Note from OpenOrc\n\nRemember BANANA");
    session.reply("OK");
    session.sidechain();
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "legacy", text: "Remember BANANA" })).resolves.toEqual({ at: appleReply });
  });

  it("refuses a message whose text appears more than once", async () => {
    const session = new Session();
    session.user("yes");
    session.reply("OK");
    session.user("yes");
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "legacy", text: "yes" })).rejects.toThrow("OpenOrc can't find this message in Claude's session.");
  });

  it("refuses a message on a branch the session has left", async () => {
    const session = new Session();
    session.user("Remember APPLE", claudeMessageUuid("m1"));
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "elsewhere", text: "Remember DATE" })).rejects.toThrow("OpenOrc can't find this message in Claude's session.");
  });

  it("refuses a named message the session has left, though the same words were said again on its current branch", async () => {
    const session = new Session();
    session.user("Remember APPLE", claudeMessageUuid("m1"));
    session.reply("OK");
    session.lines.push(
      { type: "user", uuid: "again", parentUuid: null, message: { role: "user", content: [{ type: "text", text: "Remember APPLE" }] } },
      { type: "assistant", uuid: "again-reply", parentUuid: "again", message: { role: "assistant", content: [{ type: "text", text: "OK" }] } },
    );
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m1", text: "Remember APPLE" })).rejects.toThrow("OpenOrc can't find this message in Claude's session.");
  });

  it("refuses a message from before a compaction, which Claude can no longer go back to", async () => {
    const session = new Session();
    session.user("Remember APPLE", claudeMessageUuid("m1"));
    session.reply("OK");
    session.user("Remember BANANA", claudeMessageUuid("m2"));
    session.reply("OK");
    session.compact("The user said: Remember APPLE. Remember BANANA.");
    session.user("Remember DATE", claudeMessageUuid("m3"));
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m2", text: "Remember BANANA" })).rejects.toThrow(
      "Claude compacted this conversation after this message, so it can't go back to it.",
    );
  });

  it("never takes the summary of a compaction for a message from before it, named or not", async () => {
    const session = new Session();
    session.user("Remember APPLE");
    session.reply("OK");
    session.compact("The user said: Remember APPLE.");
    session.user("Remember DATE");
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m1", text: "Remember APPLE" })).rejects.toThrow(
      "Claude compacted this conversation after this message, so it can't go back to it.",
    );
  });

  it("keeps the compaction's summary for the first message after it", async () => {
    const session = new Session();
    session.user("Remember APPLE", claudeMessageUuid("m1"));
    session.reply("OK");
    const summaryEnd = session.compact();
    session.user("Remember DATE", claudeMessageUuid("m2"));
    const dateReply = session.reply("OK");
    session.user("Remember EGG", claudeMessageUuid("m3"));
    session.reply("OK");
    const folder = session.write("s1");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m2", text: "Remember DATE" })).resolves.toEqual({ at: summaryEnd });
    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m3", text: "Remember EGG" })).resolves.toEqual({ at: dateReply });
  });

  it("says so when Claude's session file is gone", async () => {
    const folder = new Session().write("other");

    await expect(claudeCutPoint({ folder, sessionId: "s1", messageId: "m1", text: "Remember APPLE" })).rejects.toThrow(
      "Claude's session for this conversation is gone, so it can't go back to this message.",
    );
  });
});
