import { claudeConfigDir, claudeMessageUuid } from "@openorc/agents";
import { rewinds, threads } from "@openorc/db";
import type { AgentEvent, Thread } from "@openorc/protocol";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeThreads, core, live, notes, project, root, rpc } from "./test-fixtures/claude-threads.js";

claudeThreads();

const SESSION = "outside-session";
let outside: string;
let toolCalls = 0;

beforeEach(async () => {
  outside = await mkdtemp(path.join(os.tmpdir(), "openorc-rewind-outside-"));
  await writeFile(path.join(root, "notes.txt"), "start\n");
  await writeFile(path.join(outside, "notes.txt"), "line one\n");
});

afterEach(async () => {
  await rm(outside, { recursive: true, force: true });
});

const read = (file: string) => readFile(path.join(outside, file), "utf8").catch(() => null);

/**
 * One of Claude's turns: its tool calls, streamed in with an empty input that an update fills, and what they did to the
 * files. A call with `subagent` is one a subagent Claude started in the turn made.
 */
async function turn(thread: Thread, calls: { name: string; input: Record<string, unknown>; subagent?: string }[], work: () => Promise<void>) {
  const { spec, handle } = live();
  const emit = (event: Record<string, unknown>) => handle.emit("event", { runId: spec.runId, ts: Date.now(), ...event } as AgentEvent);
  emit({ type: "session.started", agent: "claude", externalSessionId: SESSION, model: "fixture" });
  for (const call of calls) {
    const toolCallId = `toolu-${++toolCalls}`;
    const by = call.subagent ? { subagentId: call.subagent } : {};
    if (call.subagent) emit({ type: "subagent.started", subagentId: call.subagent, toolCallId: `task-${call.subagent}`, title: "Write the note", agentType: "general-purpose" });
    emit({ type: "tool.started", toolCallId, name: call.name, input: {}, parentToolCallId: null, ...by });
    emit({ type: "tool.updated", toolCallId, input: call.input, ...by });
    emit({ type: "tool.completed", toolCallId, name: call.name, output: "Done", isError: false, ...by });
    if (call.subagent) emit({ type: "subagent.updated", subagentId: call.subagent, status: "completed", result: "Done" });
  }
  await work();
  emit({ type: "turn.completed", turnId: spec.runId, status: "success", durationMs: 1 });
  await vi.waitFor(() => expect(core.runs.threadActivity(thread.id)).toBe("idle"), { timeout: 10_000 });
}

/**
 * The issue's four turns, on a Claude account of its own: an Edit inside the folder, an Edit outside it, a command
 * outside it, and a Write that creates a file outside it. With `kept`, Claude's session keeps its file history as Claude
 * Code 2.1.340 writes it with file checkpointing on: a snapshot as each message arrives, a first backup as it starts
 * keeping a file, and the backups under `file-history/<session>`.
 */
async function fourTurns(kept = true) {
  const account = core.claudeAccounts.add("Work").id;
  const settings = { agent: "claude" as const, model: undefined, effort: undefined, attachments: undefined, mode: "act" as const, permissionMode: "trusted" as const };
  const thread = threads.insert(core.db, { projectId: project.id, title: "Outside", agent: "claude", model: null, mode: "act", permissionMode: "trusted", claudeAccountId: account });
  const run = await core.threads.continueThread(thread.id, { ...settings, prompt: "Inside", promptMessageId: "m1" });
  await turn(thread, [{ name: "Edit", input: { file_path: path.join(root, "notes.txt"), old_string: "start\n", new_string: "start\ninside\n" } }], () =>
    writeFile(path.join(root, "notes.txt"), "start\ninside\n"),
  );
  await rpc("runs.send", { runId: run.id, text: "Outside edit", messageId: "m2" });
  await turn(thread, [{ name: "Edit", input: { file_path: path.join(outside, "notes.txt"), old_string: "line one\n", new_string: "line one\noutside-edit\n" } }], () =>
    writeFile(path.join(outside, "notes.txt"), "line one\noutside-edit\n"),
  );
  await rpc("runs.send", { runId: run.id, text: "Outside command", messageId: "m3" });
  await turn(thread, [{ name: "Bash", input: { command: `echo outside-bash >> ${path.join(outside, "bash.txt")}` } }], () => writeFile(path.join(outside, "bash.txt"), "outside-bash\n"));
  await rpc("runs.send", { runId: run.id, text: "Outside write", messageId: "m4" });
  await turn(thread, [{ name: "Write", input: { file_path: path.join(outside, "written.txt"), content: "outside-write\n" } }], () => writeFile(path.join(outside, "written.txt"), "outside-write\n"));
  if (kept) await claudeKept(claudeConfigDir(undefined, core.claudeAccounts.environment(core.environment.current(), account).env));
  core.ledger.flush();
  return thread;
}

/** The name Claude gives a file's backup: its path's sha256, cut short, and the version. */
const backup = (file: string, version: number) => `${createHash("sha256").update(file).digest("hex").slice(0, 16)}@v${version}`;
const entry = (name: string | null, version: number) => ({ backupFileName: name, version, backupTime: "2026-12-09T17:25:50.000Z" });
/** The line Claude writes as a message arrives: the backup of every file it keeps, as the file is then. */
const snapshot = (messageId: string, tracked: Record<string, unknown>) => ({
  type: "file-history-snapshot",
  messageId: claudeMessageUuid(messageId),
  snapshot: { messageId: claudeMessageUuid(messageId), trackedFileBackups: tracked, timestamp: "2026-12-09T17:25:50.000Z" },
  isSnapshotUpdate: false,
});
/** The line Claude writes as it starts keeping a file: the file before its first edit, or null when it didn't exist. */
const delta = (messageId: string, trackingPath: string, name: string | null) => ({
  type: "file-history-delta",
  snapshotMessageId: claudeMessageUuid(messageId),
  trackingPath,
  backup: entry(name, 1),
});

/** Writes Claude's session file of `lines` in the account's config folder. */
async function session(folder: string, lines: object[]) {
  await mkdir(path.join(folder, "projects", "-fixture"), { recursive: true });
  await writeFile(path.join(folder, "projects", "-fixture", `${SESSION}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
}

/** Claude's session and backups for the four turns, as its file checkpointing keeps them. */
async function claudeKept(folder: string) {
  const notesFile = path.join(outside, "notes.txt");
  const lines = [
    snapshot("m1", {}),
    delta("m1", "notes.txt", backup(path.join(root, "notes.txt"), 1)),
    snapshot("m2", { "notes.txt": entry(backup(path.join(root, "notes.txt"), 2), 2) }),
    delta("m2", notesFile, backup(notesFile, 1)),
    snapshot("m3", { "notes.txt": entry(backup(path.join(root, "notes.txt"), 2), 2), [notesFile]: entry(backup(notesFile, 2), 2) }),
    snapshot("m4", { "notes.txt": entry(backup(path.join(root, "notes.txt"), 2), 2), [notesFile]: entry(backup(notesFile, 2), 2) }),
    delta("m4", path.join(outside, "written.txt"), null),
  ];
  await session(folder, lines);
  const backups = path.join(folder, "file-history", SESSION);
  await mkdir(backups, { recursive: true });
  await writeFile(path.join(backups, backup(path.join(root, "notes.txt"), 1)), "start\n");
  await writeFile(path.join(backups, backup(path.join(root, "notes.txt"), 2)), "start\ninside\n");
  await writeFile(path.join(backups, backup(notesFile, 1)), "line one\n");
  await writeFile(path.join(backups, backup(notesFile, 2)), "line one\noutside-edit\n");
}

/**
 * Two turns on a Claude account of its own: one that edits the folder's notes, then one whose subagent writes a new
 * file outside the folder. With `recorded`, Claude's session records that the file didn't exist before, as Claude Code
 * 2.1.341 did when a Task ran through OpenOrc's adapter; without it, Claude keeps no record of the file, as when the
 * same subagent ran in the app.
 */
async function subagentWrite(recorded: boolean) {
  const account = core.claudeAccounts.add("Helpers").id;
  const settings = { agent: "claude" as const, model: undefined, effort: undefined, attachments: undefined, mode: "act" as const, permissionMode: "trusted" as const };
  const thread = threads.insert(core.db, { projectId: project.id, title: "Subagent outside", agent: "claude", model: null, mode: "act", permissionMode: "trusted", claudeAccountId: account });
  const run = await core.threads.continueThread(thread.id, { ...settings, prompt: "Inside", promptMessageId: "m1" });
  await turn(thread, [{ name: "Edit", input: { file_path: path.join(root, "notes.txt"), old_string: "start\n", new_string: "start\ninside\n" } }], () =>
    writeFile(path.join(root, "notes.txt"), "start\ninside\n"),
  );
  await rpc("runs.send", { runId: run.id, text: "Have a subagent write a note outside", messageId: "m2" });
  await turn(thread, [{ name: "Write", input: { file_path: path.join(outside, "sub.txt"), content: "from the subagent\n" }, subagent: "helper" }], () =>
    writeFile(path.join(outside, "sub.txt"), "from the subagent\n"),
  );
  const subFile = path.join(outside, "sub.txt");
  await session(claudeConfigDir(undefined, core.claudeAccounts.environment(core.environment.current(), account).env), [
    snapshot("m1", {}),
    delta("m1", "notes.txt", backup(path.join(root, "notes.txt"), 1)),
    snapshot("m2", { "notes.txt": entry(backup(path.join(root, "notes.txt"), 2), 2) }),
    ...(recorded ? [delta("m2", subFile, null)] : []),
  ]);
  core.ledger.flush();
  return thread;
}

describe("rewinding files Claude changed outside the conversation's folder", () => {
  it("puts back a file a subagent Claude started changed outside the folder", async () => {
    const thread = await subagentWrite(true);

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m2" })).toMatchObject({
      filesBlocked: null,
      outside: [{ path: path.join(outside, "sub.txt"), added: 0, removed: 1 }],
      outsideStays: [],
    });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m2", restore: "all" });

    expect(await read("sub.txt")).toBeNull();
  });

  it("lists a file changed outside the folder that Claude kept no copy of as one that stays as it is, and leaves it", async () => {
    const thread = await subagentWrite(false);

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m1" })).toMatchObject({
      filesBlocked: null,
      files: [{ path: "notes.txt", added: 0, removed: 1 }],
      outside: [],
      outsideStays: [path.join(outside, "sub.txt")],
    });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "all" });

    expect(await notes()).toBe("start\n");
    expect(await read("sub.txt")).toBe("from the subagent\n");
  });

  it("lists the files Claude's Edit and Write calls changed outside the folder beside the folder's own, and puts them all back", async () => {
    const thread = await fourTurns();

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m1" })).toMatchObject({
      filesBlocked: null,
      files: [{ path: "notes.txt", added: 0, removed: 1 }],
      outside: [
        { path: path.join(outside, "notes.txt"), added: 0, removed: 1 },
        { path: path.join(outside, "written.txt"), added: 0, removed: 1 },
      ],
    });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "all" });

    expect(await notes()).toBe("start\n");
    expect(await read("notes.txt")).toBe("line one\n");
    expect(await read("written.txt")).toBeNull();
    expect(await read("bash.txt")).toBe("outside-bash\n");
  });

  it("offers the files of a turn that only changed files outside the folder, and puts back only those it changed from there on", async () => {
    const thread = await fourTurns();

    const preview = await core.threads.rewinds.preview({ id: thread.id, messageId: "m4" });
    expect(preview).toMatchObject({ filesBlocked: null, files: [], outside: [{ path: path.join(outside, "written.txt"), added: 0, removed: 1 }] });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m4", restore: "files" });

    expect(await read("written.txt")).toBeNull();
    expect(await read("notes.txt")).toBe("line one\noutside-edit\n");
    expect(await notes()).toBe("start\ninside\n");
  });

  it("changes nothing and names the file when a file outside the folder it would put back is read-only", async () => {
    const thread = await fourTurns();
    await chmod(path.join(outside, "notes.txt"), 0o444);

    await expect(core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "all" })).rejects.toThrow(`Couldn't put back ${path.join(outside, "notes.txt")}: it's read-only.`);

    expect(await notes()).toBe("start\ninside\n");
    expect(await read("notes.txt")).toBe("line one\noutside-edit\n");
    expect(await read("written.txt")).toBe("outside-write\n");
    expect(rewinds.latest(core.db, thread.id)).toBeNull();

    await chmod(path.join(outside, "notes.txt"), 0o644);
    await chmod(outside, 0o555);
    const removing = core.threads.rewinds.rewind({ id: thread.id, messageId: "m4", restore: "files" });
    await expect(removing.finally(() => chmod(outside, 0o755))).rejects.toThrow(`Couldn't put back ${path.join(outside, "written.txt")}: its folder is read-only.`);
    expect(await read("written.txt")).toBe("outside-write\n");
  });

  it("leaves files outside the folder as they are for a conversation Claude kept no backups for", async () => {
    const thread = await fourTurns(false);

    expect(await core.threads.rewinds.preview({ id: thread.id, messageId: "m2" })).toMatchObject({ filesBlocked: null, files: [], outside: [] });
    await core.threads.rewinds.rewind({ id: thread.id, messageId: "m1", restore: "all" });

    expect(await notes()).toBe("start\n");
    expect(await read("notes.txt")).toBe("line one\noutside-edit\n");
    expect(await read("written.txt")).toBe("outside-write\n");
  });
});
