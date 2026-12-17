import { claudeAccounts, Db, orclings, projects, runs, schedules, settings, tasks, threads } from "@openorc/db";
import { DEFAULT_CLAUDE_ACCOUNT, defaultOrclingLook, WORKSPACE_ID, type Project, type ProjectClaudeAccounts } from "@openorc/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claudeRunAccount, commentReplyAccount } from "./claude-run-account.js";
import { allowsAccount, NO_PROJECT_ACCOUNTS, projectAccountPolicy, removeAccount, startingAccount } from "./project-claude-accounts.js";
import { ProjectService } from "./projects.js";
import { AppSettingsService } from "./settings.js";

let db: Db;
let project: Project;
let work: string;
let personal: string;
let client: string;

beforeEach(() => {
  db = Db.memory();
  project = projects.insert(db, { name: "Fixture", rootPath: "/tmp/project-accounts-fixture", gitRemote: null, defaultBranch: "main", settings: {} });
  // Apart in time, so the app lists them in this order.
  vi.useFakeTimers({ toFake: ["Date"] });
  [work, personal, client] = ["Work", "Personal", "Client"].map((name, index) => {
    vi.setSystemTime(1_000 + index);
    return claudeAccounts.add(db, name).id;
  }) as [string, string, string];
  vi.useRealTimers();
});
afterEach(() => db.close());

const own = (patch: Partial<ProjectClaudeAccounts> = {}): ProjectClaudeAccounts => ({ only: true, accountIds: [work, personal], defaultId: personal, autoSwitch: true, ...patch });
const choose = (claudeAccounts: ProjectClaudeAccounts | null) => projects.updateSettings(db, project.id, { claudeAccounts });

describe("projectAccountPolicy", () => {
  it("follows the app's accounts, default and switch for a project without its own, one that turned them off, and the Workspace", () => {
    claudeAccounts.update(db, { id: client, makeDefault: true });
    const app = { restricted: false, allowed: [DEFAULT_CLAUDE_ACCOUNT, work, personal, client], defaultId: client, autoSwitch: true };
    expect(projectAccountPolicy(db, project.id, { claudeAccountAutoSwitch: true, claudeAccountsSeparate: false })).toEqual(app);
    choose(own({ only: false, autoSwitch: false }));
    expect(projectAccountPolicy(db, project.id, { claudeAccountAutoSwitch: true, claudeAccountsSeparate: false })).toEqual(app);
    expect(projectAccountPolicy(db, WORKSPACE_ID, { claudeAccountAutoSwitch: false, claudeAccountsSeparate: false })).toEqual({ ...app, autoSwitch: false });
    expect(projectAccountPolicy(db, "missing-project", { claudeAccountAutoSwitch: false, claudeAccountsSeparate: false }).restricted).toBe(false);
  });

  it("allows only the project's enabled accounts, in the app's order, with its own default and switch", () => {
    choose(own({ accountIds: [personal, work], autoSwitch: false }));
    expect(projectAccountPolicy(db, project.id, { claudeAccountAutoSwitch: true, claudeAccountsSeparate: false })).toEqual({
      restricted: true,
      allowed: [work, personal],
      defaultId: personal,
      autoSwitch: false,
    });
  });

  it("drops disabled and removed accounts as it reads, without rewriting the selection, and falls back to the first allowed", () => {
    choose(own({ accountIds: [work, personal, "gone"], defaultId: personal }));
    claudeAccounts.update(db, { id: personal, enabled: false });
    expect(projectAccountPolicy(db, project.id)).toMatchObject({ restricted: true, allowed: [work], defaultId: work });
    expect(projects.get(db, project.id)?.settings.claudeAccounts?.accountIds).toEqual([work, personal, "gone"]);
    claudeAccounts.update(db, { id: personal, enabled: true });
    expect(projectAccountPolicy(db, project.id)).toMatchObject({ allowed: [work, personal], defaultId: personal });
  });

  it("allows nothing when none of the project's accounts is usable, and new starts say so", () => {
    choose(own({ accountIds: [work], defaultId: work }));
    claudeAccounts.update(db, { id: work, enabled: false });
    const policy = projectAccountPolicy(db, project.id);
    expect(policy).toMatchObject({ restricted: true, allowed: [] });
    expect(allowsAccount(policy, work)).toBe(false);
    expect(() => startingAccount(db, project.id, undefined)).toThrow(NO_PROJECT_ACCOUNTS);
    expect(() => startingAccount(db, project.id, client)).toThrow(NO_PROJECT_ACCOUNTS);
    expect(() => startingAccount(db, project.id, work, "inherited")).toThrow(NO_PROJECT_ACCOUNTS);
    // A thread that is not Claude's still starts, its account only carried along.
    expect([startingAccount(db, project.id, undefined, "unused"), startingAccount(db, project.id, work, "unused")]).toEqual([DEFAULT_CLAUDE_ACCOUNT, DEFAULT_CLAUDE_ACCOUNT]);
  });
});

describe("startingAccount", () => {
  it("starts where it was asked, or on the app's default, in a project that follows the app's", () => {
    expect(startingAccount(db, project.id, undefined)).toBe(DEFAULT_CLAUDE_ACCOUNT);
    expect(startingAccount(db, project.id, client)).toBe(client);
  });

  it("refuses an account a person chose that the project does not use, and replaces one passed down", () => {
    choose(own());
    expect(startingAccount(db, project.id, undefined)).toBe(personal);
    expect(startingAccount(db, project.id, work)).toBe(work);
    expect(() => startingAccount(db, project.id, client)).toThrow("This project only uses these Claude accounts: Work, Personal.");
    expect(startingAccount(db, project.id, client, "inherited")).toBe(personal);
    expect(startingAccount(db, project.id, client, "own")).toBe(client);
  });

  it("refuses to carry work over to another account while accounts are kept separate", () => {
    choose(own());
    new AppSettingsService(db).set({ claudeAccountsSeparate: true });
    expect(startingAccount(db, project.id, work, "inherited")).toBe(work);
    expect(() => startingAccount(db, project.id, client, "inherited")).toThrow("This project doesn't use Client, and Settings keeps Claude accounts separate, so this can't start on another account.");
    expect(startingAccount(db, project.id, undefined, "inherited")).toBe(personal);
    expect(startingAccount(db, project.id, client, "own")).toBe(client);
  });

  it("gives another agent's thread the project's default for an account the project does not use, and refuses it while accounts are kept separate", () => {
    choose(own());
    const started = () => [work, client, undefined].map((requested) => startingAccount(db, project.id, requested, "unused"));
    expect(started()).toEqual([work, personal, personal]);
    new AppSettingsService(db).set({ claudeAccountsSeparate: true });
    expect(() => started()).toThrow("This project doesn't use Client, and Settings keeps Claude accounts separate, so this can't start on another account.");
    expect([startingAccount(db, project.id, work, "unused"), startingAccount(db, project.id, undefined, "unused")]).toEqual([work, personal]);
    // With none of the project's accounts enabled it still starts when it asks for none.
    for (const id of [work, personal]) claudeAccounts.update(db, { id, enabled: false });
    expect(startingAccount(db, project.id, undefined, "unused")).toBe(DEFAULT_CLAUDE_ACCOUNT);
  });
});

describe("switching at usage limits", () => {
  it("never switches while accounts are kept separate, whatever the app or the project says", () => {
    expect(projectAccountPolicy(db, project.id, { claudeAccountAutoSwitch: true, claudeAccountsSeparate: true }).autoSwitch).toBe(false);
    choose(own({ autoSwitch: true }));
    expect(projectAccountPolicy(db, project.id, { claudeAccountAutoSwitch: true, claudeAccountsSeparate: true }).autoSwitch).toBe(false);
    expect(projectAccountPolicy(db, project.id, { claudeAccountAutoSwitch: false, claudeAccountsSeparate: false }).autoSwitch).toBe(true);
  });
});

describe("ProjectService.updateSettings", () => {
  it("refuses a selection that could not work, and the Workspace", () => {
    const service = new ProjectService(db);
    const save =
      (claudeAccounts: ProjectClaudeAccounts, id = project.id) =>
      () =>
        service.updateSettings(id, { claudeAccounts });
    expect(save(own({ accountIds: [], defaultId: null }))).toThrow("Choose at least one Claude account for this project.");
    expect(save(own({ accountIds: [work, "gone"] }))).toThrow(/no longer available/);
    expect(save(own({ defaultId: client }))).toThrow(/default Claude account/);
    expect(save(own({ defaultId: null }))).toThrow(/default Claude account/);
    expect(save(own(), WORKSPACE_ID)).toThrow("The Workspace uses the app's Claude accounts.");
    expect(projects.get(db, project.id)?.settings.claudeAccounts).toBeNull();
    // Turned off, nothing is checked: the selection is only kept for later.
    expect(service.updateSettings(project.id, { claudeAccounts: own({ only: false, accountIds: [], defaultId: null }) }).settings.claudeAccounts?.only).toBe(false);
  });

  it("saves a selection once, records it, and keeps it when an older app saves its worktree settings", () => {
    const service = new ProjectService(db);
    service.updateSettings(project.id, { claudeAccounts: own({ accountIds: [work, personal, work] }) });
    expect(projects.get(db, project.id)?.settings.claudeAccounts).toEqual(own());
    expect(db.stmt("SELECT action FROM audit_events WHERE resource_id = ?").all(project.id)).toContainEqual({ action: "project.settings" });
    service.updateSettings(project.id, { branchPrefix: "older", worktreeInclude: [".env"], setupScript: null });
    expect(projects.get(db, project.id)?.settings).toMatchObject({ branchPrefix: "older", claudeAccounts: own() });
  });
});

describe("removeAccount", () => {
  const conversation = { title: "Conversation", agent: "claude" as const, model: null, mode: "act" as const, permissionMode: "autonomous" as const };

  it("moves what used the account to its project's default or the app's, keeps its runs as history and forgets what was kept under its name", () => {
    claudeAccounts.update(db, { id: work, makeDefault: true });
    const other = projects.insert(db, { name: "Other", rootPath: "/tmp/project-accounts-other", gitRemote: null, defaultBranch: "main", settings: {} });
    choose(own({ defaultId: work }));
    const restricted = threads.insert(db, { ...conversation, projectId: project.id, claudeAccountId: work });
    const schedule = schedules.insert(db, { ...conversation, projectId: project.id, prompt: "Review", effort: null, workspaceMode: "current", everyMinutes: 60, claudeAccountId: work });
    const elsewhere = threads.insert(db, { ...conversation, projectId: other.id, claudeAccountId: work });
    const untouched = threads.insert(db, { ...conversation, projectId: project.id, claudeAccountId: client });
    const home = threads.insert(db, { ...conversation, projectId: project.id, claudeAccountId: work });
    const draft = {
      name: "Ada",
      look: defaultOrclingLook,
      settings: { agent: "claude" as const, model: "fixture", effort: null, fastMode: false },
      permission: "allow" as const,
      claudeAccountId: work,
    };
    orclings.insert(db, { id: "ada", draft, threadId: home.id });
    threads.update(db, home.id, { orclingId: "ada" });
    const run = runs.insert(db, { ...conversation, id: "run-on-work", taskId: null, threadId: restricted.id, claudeAccountId: work });
    for (const key of [`system.last:${work}`, `models.last:claude:${work}`, `system.last:${personal}`]) settings.set(db, key, "{}");

    expect(removeAccount(db, work)).toBe(DEFAULT_CLAUDE_ACCOUNT);

    expect(claudeAccounts.list(db).map((account) => account.id)).toEqual([DEFAULT_CLAUDE_ACCOUNT, personal, client]);
    expect(() => claudeAccounts.get(db, work)).toThrow(/no longer available/);
    expect(claudeAccounts.defaultId(db)).toBe(DEFAULT_CLAUDE_ACCOUNT);
    expect(projects.get(db, project.id)?.settings.claudeAccounts).toEqual(own({ accountIds: [personal], defaultId: personal }));
    expect(threads.get(db, restricted.id)?.claudeAccountId).toBe(personal);
    expect(schedules.get(db, schedule.id)?.claudeAccountId).toBe(personal);
    expect(threads.get(db, elsewhere.id)?.claudeAccountId).toBe(DEFAULT_CLAUDE_ACCOUNT);
    expect(threads.get(db, untouched.id)?.claudeAccountId).toBe(client);
    expect(orclings.get(db, "ada")?.claudeAccountId).toBe(DEFAULT_CLAUDE_ACCOUNT);
    expect(threads.get(db, home.id)?.claudeAccountId).toBe(DEFAULT_CLAUDE_ACCOUNT);
    expect(runs.get(db, run.id)?.claudeAccountId).toBe(work);
    expect([`system.last:${work}`, `models.last:claude:${work}`, `system.last:${personal}`].map((key) => settings.get(db, key))).toEqual([null, null, "{}"]);
  });

  it("leaves its Orclings and conversations on it while accounts are kept separate, and still moves its schedules", () => {
    new AppSettingsService(db).set({ claudeAccountsSeparate: true });
    claudeAccounts.update(db, { id: work, makeDefault: true });
    choose(own({ defaultId: work }));
    const kept = threads.insert(db, { ...conversation, projectId: project.id, claudeAccountId: work });
    const home = threads.insert(db, { ...conversation, projectId: project.id, claudeAccountId: work });
    orclings.insert(db, {
      id: "ada",
      draft: { name: "Ada", look: defaultOrclingLook, settings: { agent: "claude", model: "fixture", effort: null, fastMode: false }, permission: "allow", claudeAccountId: work },
      threadId: home.id,
    });
    threads.update(db, home.id, { orclingId: "ada" });
    const schedule = schedules.insert(db, { ...conversation, projectId: project.id, prompt: "Review", effort: null, workspaceMode: "current", everyMinutes: 60, claudeAccountId: work });

    expect(removeAccount(db, work)).toBe(DEFAULT_CLAUDE_ACCOUNT);

    expect(threads.get(db, kept.id)?.claudeAccountId).toBe(work);
    expect(threads.get(db, home.id)?.claudeAccountId).toBe(work);
    expect(orclings.get(db, "ada")?.claudeAccountId).toBe(work);
    expect(schedules.get(db, schedule.id)?.claudeAccountId).toBe(personal);
    expect(claudeAccounts.defaultId(db)).toBe(DEFAULT_CLAUDE_ACCOUNT);
    expect(() => claudeAccounts.get(db, work)).toThrow(/no longer available/);
  });

  it("lets a project whose only account it was follow the app's accounts again", () => {
    choose(own({ accountIds: [work], defaultId: work }));
    const thread = threads.insert(db, { ...conversation, projectId: project.id, claudeAccountId: work });
    removeAccount(db, work);
    expect(projects.get(db, project.id)?.settings.claudeAccounts).toEqual(own({ only: false, accountIds: [], defaultId: null }));
    expect(projectAccountPolicy(db, project.id).restricted).toBe(false);
    expect(threads.get(db, thread.id)?.claudeAccountId).toBe(DEFAULT_CLAUDE_ACCOUNT);
  });

  it("gives the project an enabled default among the accounts it has left", () => {
    choose(own({ accountIds: [work, personal, client], defaultId: work }));
    claudeAccounts.update(db, { id: personal, enabled: false });
    removeAccount(db, work);
    expect(projects.get(db, project.id)?.settings.claudeAccounts).toEqual(own({ accountIds: [personal, client], defaultId: client }));
  });

  it("refuses the existing CLI login, and the default while no other account is enabled, changing nothing", () => {
    choose(own({ defaultId: work }));
    expect(() => removeAccount(db, DEFAULT_CLAUDE_ACCOUNT)).toThrow(/CLI login can't be removed/);
    claudeAccounts.update(db, { id: work, makeDefault: true });
    for (const id of [DEFAULT_CLAUDE_ACCOUNT, personal, client]) claudeAccounts.update(db, { id, enabled: false });
    expect(() => removeAccount(db, work)).toThrow(/Enable another Claude account/);
    expect(claudeAccounts.defaultId(db)).toBe(work);
    expect(projects.get(db, project.id)?.settings.claudeAccounts).toEqual(own({ defaultId: work }));
  });

  it("goes on with a task whose last run was on the account on an earlier run's account that is still there, else its project's default", () => {
    choose(own());
    const task = tasks.insert(db, { projectId: project.id, threadId: null, title: "Ship it", spec: null, priority: "none", labels: [], workspaceMode: "current", baseRef: null, parentTaskId: null });
    const ranOn = (claudeAccountId: string) => runs.insert(db, { ...conversation, id: crypto.randomUUID(), taskId: task.id, threadId: null, claudeAccountId });
    const next = () => claudeRunAccount(db, { scope: { task, thread: null } });
    const reply = () => claudeRunAccount(db, { scope: { task: null, thread: null, comment: { id: "reply", task } } });
    ranOn(work);
    expect([next(), reply(), commentReplyAccount(db, task)]).toEqual([work, work, work]);

    removeAccount(db, work);
    expect([next(), reply(), commentReplyAccount(db, task)]).toEqual([personal, personal, personal]);

    ranOn(client);
    ranOn(personal);
    removeAccount(db, personal);
    expect([next(), reply()]).toEqual([client, client]);
  });

  it("starts work whose chosen account was removed since on the project's default, even while accounts are kept separate", () => {
    choose(own());
    removeAccount(db, work);
    expect(startingAccount(db, project.id, work, "chosen")).toBe(personal);
    new AppSettingsService(db).set({ claudeAccountsSeparate: true });
    expect(startingAccount(db, project.id, work, "inherited")).toBe(personal);
    expect(startingAccount(db, WORKSPACE_ID, work, "unused")).toBe(DEFAULT_CLAUDE_ACCOUNT);
  });
});
