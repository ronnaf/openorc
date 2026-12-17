import { CodexAdapter, RunHandle } from "@openorc/agents";
import { Db, orclingGroups, orclings, projects, threads } from "@openorc/db";
import { commitAll, git } from "@openorc/git";
import { DEFAULT_CLAUDE_ACCOUNT, defaultOrclingLook, type ModelOption, type Project, type RunSpec, type Thread, type ThreadActivity } from "@openorc/protocol";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { OpenOrc } from "../openorc.js";
import { rpcClient } from "../rpc-test-client.js";
import { ThreadResolveAll } from "./thread-resolve-all.js";

let db: Db;
let project: Project;
/** What each thread is doing, by id; any other is idle. */
let doing: Map<string, ThreadActivity>;
let invalidate: Mock<(keys: string[]) => void>;
let service: ThreadResolveAll;

beforeEach(() => {
  db = Db.memory();
  project = projects.insert(db, { name: "Kept here", rootPath: "/repo", gitRemote: null, defaultBranch: null, settings: {} });
  doing = new Map();
  invalidate = vi.fn<(keys: string[]) => void>();
  service = new ThreadResolveAll({ db, runs: { threadActivity: (id) => doing.get(id) ?? "idle" }, invalidate });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

function thread(title: string, { parent, relation = "started", projectId = project.id }: { parent?: Thread; relation?: "started" | "subagent"; projectId?: string } = {}): Thread {
  const row = threads.insert(db, { projectId, title, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
  return parent ? threads.update(db, row.id, { parentThreadId: parent.id, parentRelation: relation }) : row;
}

const archivedAt = (t: Thread) => threads.get(db, t.id)?.archivedAt ?? null;
const audited = () => db.stmt("SELECT action, resource_id, metadata FROM audit_events ORDER BY id").all() as { action: string; resource_id: string; metadata: string }[];

describe("what Resolve all threads would take", () => {
  it("counts the roots the project's group lists, past any page, and leaves those held apart out", () => {
    const quiet = thread("Quiet");
    thread("Started under it", { parent: quiet });
    threads.update(db, thread("Pinned").id, { pinnedAt: 1 });
    threads.update(db, thread("Snoozed").id, { snoozedUntil: Date.now() + 60_000 });
    thread("Elsewhere", { projectId: projects.insert(db, { name: "Other", rootPath: "/other", gitRemote: null, defaultBranch: null, settings: {} }).id });
    const home = thread("Gloop");
    const settings = { agent: "claude", model: "fixture", effort: null, fastMode: false } as const;
    orclings.insert(db, { id: "gloop", threadId: home.id, draft: { name: "Gloop", look: defaultOrclingLook, settings, permission: "approve", claudeAccountId: DEFAULT_CLAUDE_ACCOUNT } });
    orclingGroups.create(db, thread("Group chat").id, ["gloop"], null);
    threads.resolve(db, thread("Resolved before").id, 1);

    expect(service.preview(project.id)).toEqual({ ids: [quiet.id], aged: [], staying: 0 });
  });

  it("names apart the roots Resolved holds already by their age, as the rows the person sees are what it counts", () => {
    const recent = thread("Worked today");
    const old = thread("Quiet since last week");
    const oldWithRecentChild = thread("Quiet, with a thread under it at work today");
    thread("Child at work today", { parent: oldWithRecentChild });
    const lastWeek = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const id of [old.id, oldWithRecentChild.id]) db.stmt("UPDATE threads SET last_activity_at = ? WHERE id = ?").run(lastWeek, id);

    const preview = service.preview(project.id);
    expect(preview.ids.sort()).toEqual([recent.id, oldWithRecentChild.id].sort());
    expect(preview.aged).toEqual([old.id]);
    // A project that does not resolve quiet threads shows its old ones in its rows, so they are counted with the rest.
    projects.updateSettings(db, project.id, { autoResolve: false });
    expect(service.preview(project.id)).toEqual({ ids: expect.arrayContaining([recent.id, old.id, oldWithRecentChild.id]), aged: [], staying: 0 });
  });

  it("leaves a thread that is working or waiting on the person, or one with work under it a resolve would take", () => {
    const quiet = thread("Quiet");
    doing.set(thread("Running").id, "running");
    doing.set(thread("Asking").id, "waiting");
    const parent = thread("Idle parent");
    doing.set(thread("Busy child", { parent }).id, "running");
    // A pinned child stays out of a resolve, so its work keeps nothing of its parent's.
    const pinnedParent = thread("Parent of a pinned child");
    const pinned = thread("Pinned child", { parent: pinnedParent });
    threads.update(db, pinned.id, { pinnedAt: 1 });
    doing.set(pinned.id, "running");

    const { ids, staying } = service.preview(project.id);
    expect(ids.sort()).toEqual([quiet.id, pinnedParent.id].sort());
    expect(staying).toBe(3);
  });

  it("keeps an old thread that waits on the person in the list it stays in, rather than among those Resolved holds", () => {
    const old = thread("Asking since last week");
    db.stmt("UPDATE threads SET last_activity_at = ? WHERE id = ?").run(Date.now() - 7 * 24 * 60 * 60 * 1000, old.id);
    doing.set(old.id, "waiting");
    expect(service.preview(project.id)).toEqual({ ids: [], aged: [], staying: 1 });
  });
});

describe("resolving them", () => {
  it("resolves the roots it was given with the threads under them, in one moment, with a record of each and one word to the windows", () => {
    const root = thread("Root");
    const child = thread("Child", { parent: root });
    const grandchild = thread("Grandchild", { parent: child });
    const helper = thread("Helper", { parent: root, relation: "subagent" });
    const other = thread("Another root");
    const { ids } = service.preview(project.id);
    // The clock moves on every read of it, so only one moment shared by all of them gives each the same.
    let clock = 50_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock++);

    const result = service.resolve(project.id, ids);
    expect(result.resolved.sort()).toEqual([root.id, child.id, grandchild.id, other.id].sort());
    expect([root, child, grandchild, other].map(archivedAt)).toEqual(Array(4).fill(result.archivedAt));
    // A helper goes with its conversation and is never marked itself, as a single Resolve leaves it, but it is named
    // for a window that shows it.
    expect(archivedAt(helper)).toBeNull();
    expect(result.subagents).toEqual([helper.id]);
    expect(
      audited()
        .map((row) => [row.action, row.resource_id, JSON.parse(row.metadata)])
        .sort(),
    ).toEqual([root.id, other.id].map((id) => ["thread.archive", id, { archived: true, allInProject: project.id }]).sort());
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate.mock.calls[0]![0][0]).toBe("threads");
    expect(invalidate.mock.calls[0]![0].slice(1).sort()).toEqual(result.resolved.map((id) => `thread:${id}`).sort());
  });

  it("resolves only those of the given ids that may still go", () => {
    const going = thread("Still quiet");
    const busy = thread("Started working since");
    const under = thread("Under the one working", { parent: busy });
    const pinned = thread("Pinned since");
    const resolvedAlready = thread("Resolved since");
    const elsewhere = thread("In another project", { projectId: projects.insert(db, { name: "Other", rootPath: "/other", gitRemote: null, defaultBranch: null, settings: {} }).id });
    const counted = service.preview(project.id).ids;
    expect(counted.sort()).toEqual([going.id, busy.id, pinned.id, resolvedAlready.id].sort());
    doing.set(busy.id, "running");
    threads.update(db, pinned.id, { pinnedAt: 1 });
    threads.resolve(db, resolvedAlready.id, 1);
    // Begun after the count, the person was never shown it.
    const unseen = thread("Begun after the count");

    // A thread under another is no root of its own, and a thread of another project is not this one's.
    expect(service.resolve(project.id, [...counted, under.id, elsewhere.id]).resolved).toEqual([going.id]);
    expect([busy, under, pinned, unseen, elsewhere].map(archivedAt)).toEqual([null, null, null, null, null]);
    expect(archivedAt(resolvedAlready)).toBe(1);
  });

  it("resolves those Resolved holds by their age with the rest when they are sent", () => {
    const recent = thread("Worked today");
    const old = thread("Quiet since last week");
    db.stmt("UPDATE threads SET last_activity_at = ? WHERE id = ?").run(Date.now() - 7 * 24 * 60 * 60 * 1000, old.id);
    const { ids, aged } = service.preview(project.id);
    expect(service.resolve(project.id, [...ids, ...aged]).resolved.sort()).toEqual([recent.id, old.id].sort());
    expect(archivedAt(old)).toBe(archivedAt(recent));
  });

  it("names the helpers of every thread that went, at any depth, and none of a thread that stayed", () => {
    const root = thread("Root");
    const helper = thread("Helper", { parent: root, relation: "subagent" });
    const helperOfHelper = thread("Helper of the helper", { parent: helper, relation: "subagent" });
    const child = thread("Child", { parent: root });
    const helperOfChild = thread("Helper of the child", { parent: child, relation: "subagent" });
    const pinned = thread("Pinned child", { parent: root });
    threads.update(db, pinned.id, { pinnedAt: 1 });
    thread("Helper of the pinned child", { parent: pinned, relation: "subagent" });
    const busy = thread("At work");
    doing.set(busy.id, "running");
    thread("Helper of the one at work", { parent: busy, relation: "subagent" });

    const result = service.resolve(project.id, [root.id, busy.id]);
    expect(result.resolved.sort()).toEqual([root.id, child.id].sort());
    expect(result.subagents.sort()).toEqual([helper.id, helperOfHelper.id, helperOfChild.id].sort());
  });

  it("changes nothing and tells no one when nothing may go", () => {
    const running = thread("Running");
    doing.set(running.id, "running");
    const never = thread("Never counted");
    expect(service.resolve(project.id, [running.id])).toEqual({ resolved: [], subagents: [], archivedAt: null });
    expect(service.resolve(project.id, [])).toEqual({ resolved: [], subagents: [], archivedAt: null });
    expect([running, never].map(archivedAt)).toEqual([null, null]);
    expect(invalidate).not.toHaveBeenCalled();
    expect(audited()).toEqual([]);
  });
});

describe("from a window", () => {
  let dataDir: string;
  let core: OpenOrc;
  const pushes: unknown[] = [];
  const call = rpcClient(() => core);

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "openorc-resolve-all-"));
    pushes.length = 0;
    core = await OpenOrc.create({ dataDir, ephemeral: true, transport: { push: (message) => void pushes.push(message) } });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await core.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("counts and resolves a project's threads through the core, leaving the one at work", async () => {
    const owner = projects.insert(core.db, { name: "Kept here", rootPath: path.join(dataDir, "repo"), gitRemote: null, defaultBranch: null, settings: {} });
    const insert = (title: string) => threads.insert(core.db, { projectId: owner.id, title, agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
    const quiet = insert("Quiet");
    const working = insert("Working");
    vi.spyOn(core.runs, "threadActivity").mockImplementation((id) => (id === working.id ? "running" : "idle"));

    const preview = await call("threads.resolveAllPreview", { projectId: owner.id });
    expect(preview).toEqual({ ids: [quiet.id], aged: [], staying: 1 });
    const result = await call("threads.resolveAll", { projectId: owner.id, ids: preview.ids });
    expect(result).toEqual({ resolved: [quiet.id], subagents: [], archivedAt: expect.any(Number) });
    expect(threads.get(core.db, quiet.id)?.archivedAt).toBe(result.archivedAt);
    expect(threads.get(core.db, working.id)?.archivedAt).toBeNull();
    expect(pushes).toContainEqual({ type: "invalidate", keys: ["threads", `thread:${quiet.id}`] });
  });

  it.skipIf(process.platform === "win32")("leaves a thread whose start is still setting up its worktree or launching its agent", async () => {
    const repo = path.join(dataDir, "repo");
    await mkdir(repo);
    await git(repo, ["init", "-q", "-b", "main"]);
    await git(repo, ["config", "user.name", "Fixture"]);
    await git(repo, ["config", "user.email", "fixture@example.com"]);
    await writeFile(path.join(repo, "README.md"), "# Starting\n");
    await commitAll(repo, "Fixture");
    const owner = await core.projects.import(repo);
    // The setup script runs until the test lets it finish.
    const began = path.join(dataDir, "setup-began");
    const go = path.join(dataDir, "setup-go");
    const script = path.join(dataDir, "setup.cjs");
    await writeFile(
      script,
      `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(began)}, ""); const wait = setInterval(() => fs.existsSync(${JSON.stringify(go)}) && clearInterval(wait), 20);`,
    );
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    projects.updateSettings(core.db, owner.id, { setupScript: `exec ${quote(process.execPath)} ${quote(script)}` });
    // The agent's launch waits on its models until the test lets it go on.
    let launch!: () => void;
    const fixture: ModelOption = { id: "fixture", label: "Fixture", agent: "codex", isDefault: true, efforts: ["high"], defaultEffort: "high", fastMode: { supported: false } };
    const models = vi.spyOn(core.runs, "models").mockReturnValue(new Promise((resolve) => (launch = () => resolve([fixture]))));
    vi.spyOn(CodexAdapter.prototype, "start").mockImplementation((spec: RunSpec) => {
      let finish!: (code: number) => void;
      const done = new Promise<number>((resolve) => (finish = resolve));
      return new RunHandle(spec.runId, { send: async () => {}, interrupt() {}, close: () => finish(0), done });
    });
    const start = core.threads.start({
      agent: "codex",
      model: undefined,
      effort: undefined,
      attachments: undefined,
      title: undefined,
      projectId: owner.id,
      prompt: "Build it",
      mode: "act",
      permissionMode: "trusted",
      workspaceMode: "worktree",
    });
    const stays = async () => {
      const [id] = threads.listedRoots(core.db, owner.id, Date.now());
      expect(await call("threads.resolveAllPreview", { projectId: owner.id })).toEqual({ ids: [], aged: [], staying: 1 });
      expect(await call("threads.resolveAll", { projectId: owner.id, ids: [id!] })).toEqual({ resolved: [], subagents: [], archivedAt: null });
    };

    await vi.waitFor(() => access(began), { timeout: 5000 });
    await stays();
    await writeFile(go, "");
    await vi.waitFor(() => expect(models).toHaveBeenCalled(), { timeout: 5000 });
    await stays();
    launch();
    const { thread } = await start;
    expect(threads.get(core.db, thread.id)?.archivedAt).toBeNull();
  });

  it("refuses a call that names no project or carries more than its ids", async () => {
    await expect(call("threads.resolveAllPreview", { projectId: "" })).rejects.toThrow();
    await expect(call("threads.resolveAll", { projectId: "p", ids: ["t"], everything: true } as never)).rejects.toThrow();
  });
});
