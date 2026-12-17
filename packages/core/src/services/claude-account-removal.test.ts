import { RunHandle, type AgentLaunchEnvironment, type RewindCut, type RewindCutInput } from "@openorc/agents";
import { claudeAccounts, Db, LedgerWriter, projects, runs, threads } from "@openorc/db";
import { git } from "@openorc/git";
import type { Project, RunSpec } from "@openorc/protocol";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FrameCoalescer } from "../frames.js";
import { ClaudeAccountService } from "./claude-accounts.js";
import { claudeRunAccount } from "./claude-run-account.js";
import { RunService } from "./runs.js";
import { AppSettingsService } from "./settings.js";
import type { EnvSnapshot } from "./shell-environment.js";
import { claudeCliStandIn } from "./test-fixtures/claude-cli-stand-in.js";
import { ThreadService } from "./threads.js";
import { WorkspaceWriters } from "./workspace-writers.js";
import { WorkspaceService } from "./workspace.js";

/*
 * Removals of an added account with conversations on it, in a core whose agent processes and whose Claude CLI are both
 * stand-ins: removal runs the CLI to sign the account out, so the snapshot names the stand-in and nothing else.
 */
let root: string;
let cliFolder: string;
let db: Db;
let ledger: LedgerWriter;
let snapshot: EnvSnapshot;
let accounts: ClaudeAccountService;
let service: RunService;
let workspace: WorkspaceService;
let conversations: ThreadService;
let project: Project;
const quiet = { info() {}, warn() {}, error() {} };
const started: { spec: RunSpec; launch: AgentLaunchEnvironment; handle: RunHandle }[] = [];
const cutPoint = vi.fn(async (_input: RewindCutInput): Promise<RewindCut> => ({ at: "reply-to-first" }));

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "openorc-account-removal-"));
  cliFolder = path.join(root, "cli-login");
  await git(root, ["init", "-q", "-b", "main"]);
  snapshot = {
    revision: 1,
    shell: "/bin/sh",
    path: process.env.PATH ?? "",
    binaries: { claude: await claudeCliStandIn(root), codex: null, opencode: null, omp: null, cursor: null, pi: null, antigravity: null, fx: null },
    env: Object.freeze({ HOME: root, PATH: process.env.PATH ?? "", CLAUDE_CONFIG_DIR: cliFolder }),
  };
  db = Db.memory();
  ledger = new LedgerWriter(db);
  project = projects.insert(db, { name: "Fixture", rootPath: root, gitRemote: null, defaultBranch: "main", settings: {} });
  const writers = new WorkspaceWriters();
  accounts = new ClaudeAccountService(
    db,
    root,
    () => snapshot,
    () => {},
    (id) => service.hasClaudeSessions(id),
    (id) => service.retireIdleClaudeSessions(id),
  );
  started.length = 0;
  cutPoint.mockClear();
  const start = (spec: RunSpec, launch: AgentLaunchEnvironment): RunHandle => {
    let finish!: (code: number) => void;
    const done = new Promise<number>((resolve) => {
      finish = resolve;
    });
    const handle: RunHandle = new RunHandle(spec.runId, {
      send: async () => {},
      interrupt() {},
      close() {
        handle.emit("exit", 0);
        finish(0);
      },
      done,
    });
    started.push({ spec, launch, handle });
    return handle;
  };
  service = new RunService(
    db,
    ledger,
    new FrameCoalescer(() => {}),
    async () => ({ port: 0, urlForRun: () => "http://fixture.invalid", revoke() {}, async close() {} }),
    () => {},
    quiet,
    {
      environment: () => snapshot,
      claudeEnvironment: (environment, id) => accounts.environment(environment, id),
      claudeAccountFor: (input) => claudeRunAccount(db, input),
      brief: () => "",
      onRunFinished() {},
      onThreadTurn() {},
      notify() {},
      claudeVersion: async () => null,
    },
    { codex: { start }, claude: { start, cutPoint }, opencode: { start }, omp: { start }, cursor: { start }, pi: { start }, antigravity: { start }, fx: { start } },
    writers,
  );
  workspace = new WorkspaceService(db, { dataDir: root }, quiet, writers);
  conversations = new ThreadService(
    db,
    service,
    workspace,
    () => {},
    quiet,
    async () => null,
    writers,
    undefined,
    (id, sessionId) => accounts.claudeFolder(id, sessionId),
    { flush: () => ledger.flush(), reload() {} },
  );
});
afterEach(async () => {
  conversations.stopAccepting();
  await service.closeAll();
  await accounts.close();
  await workspace.shutdown();
  await conversations.shutdown();
  ledger.close();
  db.close();
  await rm(root, { recursive: true, force: true });
});

const input = {
  agent: "claude" as const,
  model: "fixture",
  effort: undefined,
  mode: "plan" as const,
  permissionMode: "review" as const,
  workspaceMode: "current" as const,
  prompt: "Study this",
  attachments: undefined,
  title: undefined,
};
const folderOf = (id: string) => path.join(root, "claude-accounts", id);
const sessionIn = (folder: string, id: string) => path.join(folder, "projects", "-fixture", `${id}.jsonl`);
const backupIn = (folder: string, id: string) => path.join(folder, "file-history", id, "0123456789abcdef@v1");

/** An added account that is signed in, as the stand-in CLI reads it. */
async function signedIn(name: string): Promise<string> {
  const { id } = accounts.add(name);
  await mkdir(folderOf(id), { recursive: true });
  await writeFile(path.join(folderOf(id), "connected"), "fixture");
  return id;
}

/** A conversation whose one turn on `account` left a session, and a backup of a file it edited, in the account's folder. */
async function conversationOn(account: string, sessionId: string) {
  const { thread, run } = await conversations.start({ ...input, projectId: project.id, claudeAccountId: account, promptMessageId: `${sessionId}-m1` });
  const { handle } = started.at(-1)!;
  handle.emit("event", { type: "session.started", runId: run!.id, ts: Date.now(), agent: "claude", externalSessionId: sessionId, model: "fixture" });
  handle.emit("event", { type: "message.completed", runId: run!.id, ts: Date.now(), messageId: `${sessionId}-reply`, role: "assistant", text: "Done" });
  handle.emit("event", { type: "turn.completed", runId: run!.id, ts: Date.now(), turnId: "first", status: "success", durationMs: 1 });
  await vi.waitFor(() => expect(service.threadActivity(thread.id)).toBe("idle"));
  await conversations.sendToRun(run!.id, "Go on", undefined, `${sessionId}-m2`);
  handle.emit("event", { type: "turn.completed", runId: run!.id, ts: Date.now(), turnId: "second", status: "success", durationMs: 1 });
  await vi.waitFor(() => expect(service.threadActivity(thread.id)).toBe("idle"));
  for (const file of [sessionIn(folderOf(account), sessionId), backupIn(folderOf(account), sessionId)]) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${sessionId}\n`);
  }
  return thread;
}

it("hands the Claude session of each conversation that moves to the account it moves to, before the folder goes", async () => {
  const [work, personal] = [await signedIn("Work"), await signedIn("Personal")] as [string, string];
  const moved = await conversationOn(work, "work-session");
  // One the person had switched to Personal, which has not run there yet: its newest session is still Work's.
  const switched = await conversationOn(work, "switched-session");
  await conversations.switchClaudeAccount(switched.id, personal);

  await expect(accounts.remove(work)).resolves.toEqual({ movedTo: "claude-cli" });

  await expect(stat(folderOf(work))).rejects.toThrow();
  expect(threads.get(db, moved.id)?.claudeAccountId).toBe("claude-cli");
  expect(await readFile(sessionIn(cliFolder, "work-session"), "utf8")).toBe("work-session\n");
  expect(await readFile(backupIn(cliFolder, "work-session"), "utf8")).toBe("work-session\n");
  expect(await readFile(sessionIn(folderOf(personal), "switched-session"), "utf8")).toBe("switched-session\n");
  await expect(stat(sessionIn(cliFolder, "switched-session"))).rejects.toThrow();

  await conversations.continueThread(moved.id, input);
  const next = started.at(-1)!;
  expect([next.spec.resumeSessionId, next.spec.forkSession, next.launch.env.CLAUDE_CONFIG_DIR]).toEqual(["work-session", true, cliFolder]);
  expect(next.spec.systemPromptAppendix ?? "").not.toContain("Handoff:");
  await conversations.continueThread(switched.id, input);
  const other = started.at(-1)!;
  expect([other.spec.resumeSessionId, other.spec.forkSession, other.launch.env.CLAUDE_CONFIG_DIR]).toEqual(["switched-session", true, folderOf(personal)]);
});

it("rewinds a moved conversation to a message from before the removal, reading its session where it went", async () => {
  const work = await signedIn("Work");
  const thread = await conversationOn(work, "work-session");
  await accounts.remove(work);

  await expect(conversations.rewinds.rewind({ id: thread.id, messageId: "work-session-m2", restore: "conversation" })).resolves.toEqual({ draft: { text: "Go on", attachments: [] } });
  expect(cutPoint).toHaveBeenLastCalledWith(expect.objectContaining({ folder: cliFolder, sessionId: "work-session", messageId: "work-session-m2" }));
  await conversations.continueThread(thread.id, input);
  const next = started.at(-1)!;
  expect([next.spec.resumeSessionId, next.spec.forkSession, next.spec.resumeSessionAt, next.launch.env.CLAUDE_CONFIG_DIR]).toEqual(["work-session", true, "reply-to-first", cliFolder]);
});

it("keeps the folder, and the sessions in it, while one of them can't be handed over, and hands it over at the next start", async () => {
  const work = await signedIn("Work");
  const thread = await conversationOn(work, "work-session");
  // The CLI login's folder can't take the session: a file is in the way of its projects folder.
  await mkdir(cliFolder, { recursive: true });
  await writeFile(path.join(cliFolder, "projects"), "in the way");

  await expect(accounts.remove(work)).resolves.toEqual({ movedTo: "claude-cli" });
  expect(await readFile(sessionIn(folderOf(work), "work-session"), "utf8")).toBe("work-session\n");
  // Until then the conversation still goes on from its session, read where it stayed.
  expect(accounts.claudeFolder(work, "work-session")).toBe(folderOf(work));

  await rm(path.join(cliFolder, "projects"));
  await accounts.sweepRemoved();
  await expect(stat(folderOf(work))).rejects.toThrow();
  await conversations.continueThread(thread.id, input);
  expect([started.at(-1)!.spec.resumeSessionId, started.at(-1)!.spec.forkSession]).toEqual(["work-session", true]);
});

it("leaves its conversations and their sessions with the account while accounts are kept separate", async () => {
  const work = await signedIn("Work");
  const thread = await conversationOn(work, "work-session");
  new AppSettingsService(db).set({ claudeAccountsSeparate: true });

  await accounts.remove(work);

  expect(threads.get(db, thread.id)?.claudeAccountId).toBe(work);
  await expect(stat(folderOf(work))).rejects.toThrow();
  await expect(stat(sessionIn(cliFolder, "work-session"))).rejects.toThrow();
  await expect(conversations.rewinds.rewind({ id: thread.id, messageId: "work-session-m2", restore: "conversation" })).rejects.toThrow(
    "This part of the conversation ran on a Claude account that was removed, and its Claude session went with the account.",
  );
});

it("starts no run on the account while Claude signs it out, so none loses its folder mid-turn", async () => {
  const work = await signedIn("Work");
  const thread = await conversationOn(work, "work-session");
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_LOGOUT_MS: "300" } };
  const starts = started.length;

  const removal = accounts.remove(work);
  // The removal has closed the conversation's idle process and waits for Claude.
  await vi.waitFor(() => expect(service.liveRunForThread(thread.id)).toBeNull());
  await expect(conversations.continueThread(thread.id, input)).rejects.toThrow("“Work” is being removed.");
  await removal;

  expect(started).toHaveLength(starts);
  expect(service.hasClaudeSessions(work)).toBe(false);
  expect(runs.listForThread(db, thread.id).filter((run) => run.state === "running" || run.state === "starting")).toEqual([]);
  expect(claudeAccounts.list(db).map((account) => account.id)).toEqual(["claude-cli"]);
});
