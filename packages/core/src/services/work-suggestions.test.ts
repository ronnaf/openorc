import { afterEach, expect, it, vi } from "vitest";
import { Db, LedgerWriter, claudeAccounts, projects, runs, threads } from "@openorc/db";
import { WORKSPACE_ID, type HarnessId, type Project } from "@openorc/protocol";
import type { Completion } from "./text-generation.js";
import { SUGGESTER, suggestionSchema } from "./work-suggestion-prompt.js";
import type { ProjectSignals } from "./work-suggestion-signals.js";
import { WorkSuggestionService } from "./work-suggestions.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const databases: Db[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const nothing: ProjectSignals = { sessions: [], memories: [], tasks: [], threads: [], pulls: [], issues: [], commits: [] };
/** What a look reads: one open issue, named by its number. */
const reading = (number: number): ProjectSignals => ({
  ...nothing,
  issues: [{ number, title: "Send fails after a retry", url: `https://github.com/acme/app/issues/${number}`, labels: ["bug"], day: "2026-01-01" }],
});
/** A suggestion as the model writes it, citing the open issue by its tag. */
const work = (title: string, tag = "[#4]") => ({
  title,
  reason: `The evidence shows ${title} is due.`,
  why: `The issue is open and no thread or pull request takes it on. Until ${title} is done, the send keeps failing.`,
  evidence: [tag],
  prompt: `Look into ${title} and say what done looks like.`,
});
/** The same suggestion as it is kept: its tag turned into the issue the look read. */
const shown = (title: string, number = 4) => ({
  ...work(title),
  evidence: [{ kind: "issue", label: `#${number}`, title: "Send fails after a retry", detail: "bug", opens: { what: "page", url: `https://github.com/acme/app/issues/${number}` } }],
});
const answered = (...suggestions: object[]): Completion => ({ kind: "answered", text: JSON.stringify({ suggestions }), model: { provider: "claude", label: "Example" } });

function fixture() {
  const db = Db.memory();
  databases.push(db);
  const writer = new LedgerWriter(db, { artifactThresholdBytes: 500 });
  const state = { now: Date.now(), off: false, signals: reading(4), answer: answered(work("Fix the send retry"), work("Add a retry test")) };
  const signals = vi.fn(async (_project: Project, _account: string) => state.signals);
  const complete = vi.fn(async (_request: { prompt: string; system: string; schema: object; agent: string; claudeAccountId?: string }) => state.answer);
  const invalidate = vi.fn();
  const warn = vi.fn();
  /** The service as the app makes it: called again, it is the app after a restart, on the same ledger. */
  const started = () => new WorkSuggestionService({ db, signals, complete, off: () => state.off, invalidate, log: { info: vi.fn(), warn, error: vi.fn() }, now: () => state.now });
  const service = started();
  let count = 0;
  /** A project with one conversation whose last turn ended at `turnedAt`. */
  function project(name: string, agent: HarnessId = "claude", turnedAt = state.now): string {
    const { id } = projects.insert(db, { name, rootPath: `/tmp/${name}`, gitRemote: null, defaultBranch: "main", settings: {} });
    const thread = threads.insert(db, { projectId: id, title: "Work", agent, model: null, mode: "act", permissionMode: "trusted" });
    const runId = `run-${++count}`;
    runs.insert(db, { id: runId, taskId: null, threadId: thread.id, agent, model: null, mode: "act", permissionMode: "trusted" });
    writer.push({ type: "turn.completed", runId, ts: turnedAt, turnId: `turn-${runId}`, status: "success", durationMs: 1 });
    writer.flush();
    return id;
  }
  const titles = (projectId?: string) => service.list(projectId).map((item) => item.title);
  return { db, state, signals, complete, invalidate, warn, service, restarted: started, project, titles };
}

it("works out a project's suggestions on its first refresh and keeps them, asking the agent of its latest conversation", async () => {
  const f = fixture();
  const demo = f.project("demo", "codex");

  await f.service.refresh(demo);

  expect(f.complete).toHaveBeenCalledTimes(1);
  const request = f.complete.mock.calls[0]![0];
  expect(request).toMatchObject({ agent: "codex", system: SUGGESTER, schema: suggestionSchema });
  expect(request.prompt).toContain("Project: demo");
  expect(request.prompt).toContain("- [#4] Send fails after a retry (labels: bug; changed 2026-01-01)");
  expect(request.prompt).not.toContain("Turned down");
  expect(f.service.list(demo)).toEqual([
    { ...shown("Fix the send retry"), id: expect.any(String), projectId: demo, generatedAt: f.state.now },
    { ...shown("Add a retry test"), id: expect.any(String), projectId: demo, generatedAt: f.state.now },
  ]);
  expect(f.invalidate).toHaveBeenCalledWith(["suggestions"]);
});

it("asks as the Claude account of the project's latest conversation, and reads the project as that account may", async () => {
  const f = fixture();
  const demo = f.project("demo");
  const client = claudeAccounts.add(f.db, "Client").id;
  const latest = threads.insert(f.db, { projectId: demo, title: "Client work", agent: "claude", model: null, mode: "act", permissionMode: "trusted", claudeAccountId: client });
  f.db.stmt("UPDATE threads SET last_activity_at = last_activity_at + 1000 WHERE id = ?").run(latest.id);
  // A subagent's record moves after its parent's, and is no conversation of the person's.
  const helper = threads.insert(f.db, { projectId: demo, title: "Helper", agent: "codex", model: null, mode: "act", permissionMode: "trusted" });
  threads.update(f.db, helper.id, { parentThreadId: latest.id, parentRelation: "subagent" });
  f.db.stmt("UPDATE threads SET last_activity_at = last_activity_at + 2000 WHERE id = ?").run(helper.id);

  await f.service.refresh(demo);

  expect(f.signals).toHaveBeenCalledWith(expect.objectContaining({ id: demo }), client);
  expect(f.complete.mock.calls[0]![0]).toMatchObject({ agent: "claude", claudeAccountId: client });
});

it("reads what is kept without a model, and does not ask again while the suggestions are fresh", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);

  f.state.now += HOUR;
  await f.service.refresh(demo);

  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);
  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.signals).toHaveBeenCalledTimes(1);
});

it("leaves changed evidence alone inside 12 hours, and thinks again once they have passed", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);
  f.state.signals = reading(9);
  f.state.answer = answered(work("Close the stale pull request", "[#9]"));

  f.state.now += 11 * HOUR;
  await f.service.refresh(demo);
  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);

  f.state.now += 2 * HOUR;
  await f.service.refresh(demo);
  expect(f.complete).toHaveBeenCalledTimes(2);
  expect(f.service.list(demo)).toEqual([{ ...shown("Close the stale pull request", 9), id: expect.any(String), projectId: demo, generatedAt: f.state.now }]);
});

it("does not think again about the same evidence however old the suggestions are, and reads it again only 12 hours on", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);

  f.state.now += 13 * HOUR;
  await f.service.refresh(demo);
  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.signals).toHaveBeenCalledTimes(2);
  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);

  f.state.signals = reading(9);
  f.state.now += 11 * HOUR;
  await f.service.refresh(demo);
  expect(f.signals).toHaveBeenCalledTimes(2);

  f.state.now += 2 * HOUR;
  await f.service.refresh(demo);
  expect(f.complete).toHaveBeenCalledTimes(2);
});

it("takes a dismissed suggestion off the list and tells the next look it was turned down", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);
  f.invalidate.mockClear();

  f.service.dismiss(f.service.list(demo)[0]!.id);

  expect(f.titles(demo)).toEqual(["Add a retry test"]);
  expect(f.invalidate).toHaveBeenCalledWith(["suggestions"]);

  f.state.now += 13 * HOUR;
  f.state.signals = reading(9);
  f.state.answer = answered(work("fix the send retry ", "[#9]"), work("Close the stale pull request", "[#9]"));
  await f.service.refresh(demo);

  expect(f.complete.mock.calls[1]![0].prompt).toContain("# Turned down\n\nThe person turned this work down. Do not suggest it again:\n- Fix the send retry\n");
  expect(f.titles(demo)).toEqual(["Close the stale pull request"]);
});

it("keeps out what the person turned down while the model was thinking", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);
  f.state.now += 13 * HOUR;
  f.state.signals = reading(9);
  let answer!: (completion: Completion) => void;
  f.complete.mockImplementationOnce(() => new Promise<Completion>((resolve) => (answer = resolve)));

  const look = f.service.refresh(demo);
  await vi.waitFor(() => expect(f.complete).toHaveBeenCalledTimes(2));
  f.service.dismiss(f.service.list(demo)[1]!.id);
  answer(answered(work("Add a retry test", "[#9]"), work("Close the stale pull request", "[#9]")));
  await look;

  expect(f.titles(demo)).toEqual(["Close the stale pull request"]);
});

it("keeps out what the person started while the model was thinking", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);
  f.state.now += 13 * HOUR;
  f.state.signals = reading(9);
  let answer!: (completion: Completion) => void;
  f.complete.mockImplementationOnce(() => new Promise<Completion>((resolve) => (answer = resolve)));

  const look = f.service.refresh(demo);
  await vi.waitFor(() => expect(f.complete).toHaveBeenCalledTimes(2));
  f.service.started(demo, work("Fix the send retry").prompt);
  answer(answered(work("Fix the send retry", "[#9]"), work("Close the stale pull request", "[#9]")));
  await look;

  expect(f.titles(demo)).toEqual(["Close the stale pull request"]);
});

it("reads nothing of a project while background text is switched off, and looks once it is back on", async () => {
  const f = fixture();
  const demo = f.project("demo");
  f.state.off = true;

  await f.service.refresh(demo);

  expect(f.signals).not.toHaveBeenCalled();
  expect(f.complete).not.toHaveBeenCalled();
  expect(f.service.list(demo)).toEqual([]);

  f.state.off = false;
  await f.service.refresh(demo);

  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);
});

it("keeps nothing and stays quiet when the agent cannot be asked, and tries again on the next ask", async () => {
  const f = fixture();
  const demo = f.project("demo");
  f.state.answer = { kind: "unavailable", reason: "Text generation is off. Turn it on in Settings." };

  await expect(f.service.refresh(demo)).resolves.toBeUndefined();

  expect(f.service.list(demo)).toEqual([]);
  expect(f.invalidate).not.toHaveBeenCalled();
  expect(f.warn).not.toHaveBeenCalled();

  f.state.answer = answered(work("Fix the send retry"));
  await f.service.refresh(demo);
  expect(f.titles(demo)).toEqual(["Fix the send retry"]);
});

it.each<[string, Completion]>([
  ["no answer", { kind: "failed" }],
  ["an answer that is not the list asked for", { kind: "answered", text: "Here is what I would do next.", model: { provider: "claude", label: "Example" } }],
  ["suggestions that are all malformed or cite nothing the look read", answered({ title: "Fix the send retry" }, work("Cite an issue nobody read", "[#77]"))],
])("keeps nothing after %s, and does not ask again for 12 hours, in this run of the app or the next", async (_name, answer) => {
  const f = fixture();
  const demo = f.project("demo");
  f.state.answer = answer;

  await f.service.refresh(demo);
  await f.service.refresh(demo);

  expect(f.service.list(demo)).toEqual([]);
  expect(f.invalidate).not.toHaveBeenCalled();
  expect(f.complete).toHaveBeenCalledTimes(1);

  f.state.now += 11 * HOUR;
  await f.service.refresh(demo);
  await f.restarted().refresh(demo);
  expect(f.signals).toHaveBeenCalledTimes(1);

  f.state.now += 2 * HOUR;
  f.state.answer = answered(work("Fix the send retry"));
  await f.service.refresh(demo);
  expect(f.titles(demo)).toEqual(["Fix the send retry"]);
});

it("asks a model that keeps failing once every 12 hours however often the Dashboard opens, and leaves what is kept as it was", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);
  f.state.signals = reading(9);
  f.state.answer = { kind: "failed" };
  const visits = async (count: number) => {
    for (let visit = 0; visit < count; visit += 1) {
      f.state.now += 31 * 60_000;
      await f.service.refresh(demo);
    }
  };

  await visits(24);
  expect(f.complete).toHaveBeenCalledTimes(2);
  await visits(23);
  expect(f.complete).toHaveBeenCalledTimes(2);
  await visits(1);
  expect(f.complete).toHaveBeenCalledTimes(3);
  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);
});

it("keeps the suggestions that stand on something the look read, and leaves out one that stands on nothing", async () => {
  const f = fixture();
  const demo = f.project("demo");
  f.state.answer = answered(work("Cite an issue nobody read", "[#77]"), { ...work("Fix the send retry"), evidence: ["[#77]", "[#4]", "[#4]"] });

  await f.service.refresh(demo);

  expect(f.service.list(demo)).toMatchObject([shown("Fix the send retry")]);
});

it("reads a set an earlier build kept as none, and works the project out again at once without offering what was turned down", async () => {
  const f = fixture();
  const demo = f.project("demo");
  const earlier = [{ id: "kept-before", title: "Tidy the send code", reason: "Three sessions touched it.", proofs: ["3 sessions"], prompt: "Tidy the send code and say what changed." }];
  f.db
    .stmt("INSERT INTO work_suggestions (project_id, generated_at, signature, items, dismissed) VALUES (?, ?, 'earlier', ?, ?)")
    .run(demo, f.state.now - HOUR, JSON.stringify(earlier), JSON.stringify(["Add a retry test"]));

  expect(f.service.list(demo)).toEqual([]);
  expect(f.service.list()).toEqual([]);

  await f.service.refresh(demo);

  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.complete.mock.calls[0]![0].prompt).toContain("Do not suggest it again:\n- Add a retry test\n");
  expect(f.service.list(demo)).toEqual([{ ...shown("Fix the send retry"), id: expect.any(String), projectId: demo, generatedAt: f.state.now }]);
});

it("keeps the model's own answer that nothing is worth starting, so it is not asked again", async () => {
  const f = fixture();
  const demo = f.project("demo");
  f.state.answer = answered();

  await f.service.refresh(demo);
  await f.service.refresh(demo);

  expect(f.service.list(demo)).toEqual([]);
  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.invalidate).toHaveBeenCalledTimes(1);
});

it("keeps an empty list without asking a model when a look reads nothing at all", async () => {
  const f = fixture();
  const demo = f.project("demo");
  f.state.signals = nothing;

  await f.service.refresh(demo);
  f.state.now += 13 * HOUR;
  f.state.signals = reading(4);
  await f.service.refresh(demo);

  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);
});

it("runs one look at a project at a time", async () => {
  const f = fixture();
  const demo = f.project("demo");
  let answer!: (completion: Completion) => void;
  f.complete.mockImplementationOnce(() => new Promise<Completion>((resolve) => (answer = resolve)));

  const looks = [f.service.refresh(demo), f.service.refresh(demo), f.service.refresh()];
  await vi.waitFor(() => expect(f.complete).toHaveBeenCalledTimes(1));
  answer(answered(work("Fix the send retry")));
  await Promise.all(looks);

  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.titles(demo)).toEqual(["Fix the send retry"]);
});

it("looks at the three projects worked in most recently when none is named", async () => {
  const f = fixture();
  const [oldest, older, newer, newest] = [10, 8, 6, 4].map((hoursAgo) => f.project(`project-${hoursAgo}`, "claude", f.state.now - hoursAgo * HOUR));

  await f.service.refresh();

  expect(f.signals.mock.calls.map(([project]) => project.id).sort()).toEqual([older, newer, newest].sort());
  expect(f.titles(oldest)).toEqual([]);
  expect(f.titles(newest)).toEqual(["Fix the send retry", "Add a retry test"]);
});

it("looks at no project that was last worked in more than a week ago when none is named", async () => {
  const f = fixture();
  const recent = f.project("recent", "claude", f.state.now - HOUR);
  f.project("last-week", "claude", f.state.now - 8 * 24 * HOUR);

  await f.service.refresh();

  expect(f.signals.mock.calls.map(([project]) => project.id)).toEqual([recent]);
});

it("skips Workspace, a project this Mac does not have, and a project with no conversation", async () => {
  const f = fixture();
  const silent = projects.insert(f.db, { name: "silent", rootPath: "/tmp/silent", gitRemote: null, defaultBranch: "main", settings: {} }).id;
  f.db.stmt("INSERT INTO projects (id, name, root_path, settings, created_at, updated_at) VALUES (?, 'Workspace', '/tmp/workspace', '{}', 1, 1)").run(WORKSPACE_ID);
  threads.insert(f.db, { projectId: WORKSPACE_ID, title: "Chat", agent: "claude", model: null, mode: "act", permissionMode: "trusted" });

  await Promise.all([f.service.refresh(WORKSPACE_ID), f.service.refresh("cloud-only"), f.service.refresh(silent)]);

  expect(f.signals).not.toHaveBeenCalled();
  expect(f.complete).not.toHaveBeenCalled();
  expect(f.warn).not.toHaveBeenCalled();
});

it("logs a look that breaks and leaves what is kept as it was", async () => {
  const f = fixture();
  const demo = f.project("demo");
  f.signals.mockRejectedValueOnce(new Error("disk went away"));

  await expect(f.service.refresh(demo)).resolves.toBeUndefined();

  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("disk went away"));
  expect(f.service.list(demo)).toEqual([]);
});

it("leaves a project nobody looked at for a week out of every project's list, and lists it again once it is looked at", async () => {
  const f = fixture();
  const demo = f.project("demo");
  await f.service.refresh(demo);

  f.state.now += 6 * DAY;
  expect(f.titles()).toEqual(["Fix the send retry", "Add a retry test"]);

  f.state.now += 54 * DAY;
  await f.service.refresh();
  expect(f.signals).toHaveBeenCalledTimes(1);
  expect(f.titles()).toEqual([]);
  expect(f.titles(demo)).toEqual(["Fix the send retry", "Add a retry test"]);

  await f.service.refresh(demo);
  expect(f.complete).toHaveBeenCalledTimes(1);
  expect(f.titles()).toEqual(["Fix the send retry", "Add a retry test"]);
});

it("takes a suggestion off the list when a thread starts from its brief, without turning it down", async () => {
  const f = fixture();
  const [demo, other] = [f.project("demo"), f.project("other")];
  await f.service.refresh(demo);
  await f.service.refresh(other);
  f.invalidate.mockClear();

  f.service.started(demo, "Tidy the outbox.");
  expect(f.invalidate).not.toHaveBeenCalled();

  f.service.started(demo, `Check the outbox first.\n\n${work("Fix the send retry").prompt}`);
  expect(f.titles(demo)).toEqual(["Add a retry test"]);
  expect(f.titles(other)).toEqual(["Fix the send retry", "Add a retry test"]);
  expect(f.invalidate).toHaveBeenCalledWith(["suggestions"]);

  f.state.now += 13 * HOUR;
  f.state.signals = reading(9);
  await f.service.refresh(demo);
  expect(f.complete.mock.calls.at(-1)![0].prompt).not.toContain("Turned down");
});

it("lists every project's suggestions project by project, the most recently worked out first", async () => {
  const f = fixture();
  const [first, second, third] = [f.project("first"), f.project("second"), f.project("third")];
  const look = async (projectId: string, ...named: string[]) => {
    f.state.now += HOUR;
    f.state.answer = answered(...named.map((title) => work(title)));
    await f.service.refresh(projectId);
  };
  await look(first, "First A", "First B", "First C");
  await look(second, "Second A");
  await look(third, "Third A", "Third B");

  expect(f.titles()).toEqual(["Third A", "Third B", "Second A", "First A", "First B", "First C"]);
  expect(f.titles(first)).toEqual(["First A", "First B", "First C"]);

  f.service.dismiss(f.service.list(second)[0]!.id);
  expect(f.titles()).toEqual(["Third A", "Third B", "First A", "First B", "First C"]);
});
