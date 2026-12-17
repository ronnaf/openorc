import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { Db } from "./database.js";
import { claudeAccounts } from "./claude-accounts.js";
import { projects, runs, threads } from "./repos.js";
import { schedules } from "./schedules.js";
import { claudeAccountMigration } from "./claude-account-schema.js";
import { migrations } from "./schema.js";

const opened: Db[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});
const threadInput = { title: "Conversation", agent: "claude" as const, model: null, mode: "plan" as const, permissionMode: "review" as const };
function fixture() {
  const db = Db.memory();
  opened.push(db);
  const project = projects.insert(db, { name: "Fixture", rootPath: "/tmp/accounts-fixture", gitRemote: null, defaultBranch: "main", settings: {} });
  return { db, project };
}

it("pins threads and schedules to their original account after default changes", () => {
  const { db, project } = fixture();
  const original = threads.insert(db, { ...threadInput, projectId: project.id });
  const accounts = ["Work", "Personal", "Client"].map((name) => claudeAccounts.add(db, name));
  for (const account of accounts) {
    claudeAccounts.update(db, { id: account.id, makeDefault: true });
    const thread = threads.insert(db, { ...threadInput, projectId: project.id });
    const schedule = schedules.insert(db, { ...threadInput, projectId: project.id, prompt: "Review", effort: null, workspaceMode: "current", everyMinutes: 60 });
    expect(thread.claudeAccountId).toBe(account.id);
    expect(schedule.claudeAccountId).toBe(account.id);
    claudeAccounts.update(db, { id: "claude-cli", makeDefault: true });
    expect(threads.get(db, thread.id)?.claudeAccountId).toBe(account.id);
    expect(schedules.get(db, schedule.id)?.claudeAccountId).toBe(account.id);
  }
  expect(threads.get(db, original.id)?.claudeAccountId).toBe("claude-cli");
});

it("looks up resume sessions only within the chosen account", () => {
  const { db, project } = fixture();
  const thread = threads.insert(db, { ...threadInput, projectId: project.id });
  for (const name of ["Work", "Personal", "Client"]) {
    const account = claudeAccounts.add(db, name);
    const run = runs.insert(db, { ...threadInput, id: account.id, taskId: null, threadId: thread.id, claudeAccountId: account.id });
    runs.update(db, run.id, { externalSessionId: `session-${name}`, state: "success" });
    expect(runs.lastSession(db, { threadId: thread.id }, "claude", null, account.id)).toBe(`session-${name}`);
  }
  expect(runs.lastSession(db, { threadId: thread.id }, "claude", null, "claude-cli")).toBeNull();
});

it("migrates existing history and schedules to the existing CLI account", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "openorc-accounts-migration-"));
  const file = path.join(directory, "before.sqlite");
  try {
    const raw = new DatabaseSync(file);
    const before = migrations.indexOf(claudeAccountMigration);
    for (const migration of migrations.slice(0, before)) typeof migration === "string" ? raw.exec(migration) : migration(raw);
    raw.exec(`PRAGMA user_version = ${before}`);
    raw.exec("INSERT INTO projects (id,name,root_path,default_branch,settings,created_at,updated_at) VALUES ('p','Fixture','/fixture','main','{}',1,1)");
    raw.exec("INSERT INTO threads (id,project_id,title,agent,mode,permission_mode,created_at,updated_at,last_activity_at) VALUES ('t','p','Old','claude','plan','review',1,1,1)");
    raw.exec("INSERT INTO runs (id,thread_id,agent,mode,permission_mode,state,started_at) VALUES ('r','t','claude','plan','review','success',1)");
    raw.exec(
      "INSERT INTO schedules (id,project_id,title,prompt,agent,mode,permission_mode,workspace_mode,every_minutes,next_run_at,created_at,updated_at) VALUES ('s','p','Old','Review','claude','plan','review','current',60,1,1,1)",
    );
    raw.close();
    const db = Db.open(file);
    expect(threads.get(db, "t")?.claudeAccountId).toBe("claude-cli");
    expect(runs.get(db, "r")?.claudeAccountId).toBe("claude-cli");
    expect(schedules.get(db, "s")?.claudeAccountId).toBe("claude-cli");
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("takes an account under the id another host gave it, renaming and enabling it when it is there already", () => {
  const { db } = fixture();
  const made = claudeAccounts.put(db, { id: "4c1f0a52-7a0e-4b44-9d7e-1f0c2a6b8e11", name: "Work" });
  expect(made).toMatchObject({ id: "4c1f0a52-7a0e-4b44-9d7e-1f0c2a6b8e11", name: "Work", kind: "managed", enabled: true });
  claudeAccounts.update(db, { id: made.id, enabled: false });
  expect(claudeAccounts.put(db, { id: made.id, name: "Client" })).toMatchObject({ name: "Client", enabled: true, createdAt: made.createdAt });
  expect(claudeAccounts.put(db, { id: "claude-cli", name: "Personal" })).toMatchObject({ id: "claude-cli", name: "Personal", kind: "cli" });
  expect(claudeAccounts.list(db).map((account) => account.id)).toEqual(["claude-cli", made.id]);
  claudeAccounts.remove(db, made.id, { app: "claude-cli", project: () => "claude-cli", keepConversations: false });
  expect(claudeAccounts.list(db).map((account) => account.id)).toEqual(["claude-cli"]);
  expect(claudeAccounts.put(db, { id: made.id, name: "Work" })).toMatchObject({ name: "Work", enabled: true });
  expect(claudeAccounts.list(db).map((account) => account.id)).toEqual(["claude-cli", made.id]);
});

it("keeps an account's color, gives Claude's own back for null, and leaves it alone when another thing changes", () => {
  const { db } = fixture();
  const work = claudeAccounts.add(db, "Work");
  expect(work.color).toBeUndefined();
  expect(claudeAccounts.update(db, { id: work.id, color: "#5b8fea" }).color).toBe("#5b8fea");
  // A rename says nothing about the color.
  expect(claudeAccounts.update(db, { id: work.id, name: "Day job" })).toMatchObject({ name: "Day job", color: "#5b8fea" });
  expect(claudeAccounts.list(db).find((account) => account.id === work.id)?.color).toBe("#5b8fea");
  expect(claudeAccounts.update(db, { id: work.id, color: null }).color).toBeUndefined();
  expect(claudeAccounts.get(db, work.id).color).toBeUndefined();
  expect(() => claudeAccounts.update(db, { id: work.id, color: "blue" })).toThrow();
});

it("lists the sessions a removed account's folder owes other accounts: those of conversations that went on with an account still there", () => {
  const { db, project } = fixture();
  const [work, personal] = ["Work", "Personal"].map((name) => claudeAccounts.add(db, name).id) as [string, string];
  const session = (threadId: string, claudeAccountId: string, sessionId: string) => {
    const run = runs.insert(db, { ...threadInput, id: sessionId, taskId: null, threadId, claudeAccountId });
    runs.update(db, run.id, { externalSessionId: sessionId, state: "success" });
  };
  const moving = threads.insert(db, { ...threadInput, projectId: project.id, claudeAccountId: work });
  session(moving.id, work, "moving-session");
  const switched = threads.insert(db, { ...threadInput, projectId: project.id, claudeAccountId: personal });
  session(switched.id, work, "switched-session");
  session(switched.id, personal, "personal-session");
  expect(claudeAccounts.sessionsElsewhere(db, work)).toEqual([{ sessionId: "switched-session", accountId: personal }]);
  expect([claudeAccounts.has(db, work), claudeAccounts.removed(db)]).toEqual([true, []]);

  claudeAccounts.remove(db, work, { app: "claude-cli", project: () => "claude-cli", keepConversations: false });
  expect(claudeAccounts.sessionsElsewhere(db, work)).toEqual([
    { sessionId: "moving-session", accountId: "claude-cli" },
    { sessionId: "switched-session", accountId: personal },
  ]);
  expect([claudeAccounts.has(db, work), claudeAccounts.has(db, "never-added"), claudeAccounts.removed(db)]).toEqual([false, false, [work]]);

  // Conversations kept on a removed account have nowhere to take their sessions; the one that moved earlier still does.
  claudeAccounts.remove(db, personal, { app: "claude-cli", project: () => "claude-cli", keepConversations: true });
  expect(claudeAccounts.sessionsElsewhere(db, personal)).toEqual([{ sessionId: "moving-session", accountId: "claude-cli" }]);
});
