import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SHARED_CLAUDE_CONFIG_DIR } from "@openorc/agents";
import { claudeAccounts, Db, orclings, projects, threads } from "@openorc/db";
import { defaultOrclingLook } from "@openorc/protocol";
import { ClaudeAccountService } from "./claude-accounts.js";
import { AppSettingsService } from "./settings.js";
import type { EnvSnapshot } from "./shell-environment.js";
import { claudeCliStandIn } from "./test-fixtures/claude-cli-stand-in.js";

let root: string;
let db: Db;
let service: ClaudeAccountService;
let snapshot: EnvSnapshot;
const busy = vi.fn(() => false);
const fake = vi.hoisted(() => ({ chrome: null as string | null }));
vi.mock("@openorc/agents/chrome-incognito", async (original) => ({ ...(await original<typeof import("@openorc/agents/chrome-incognito")>()), chromeExecutable: () => fake.chrome }));
const changed = vi.fn();

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "openorc-accounts-"));
  const binary = await claudeCliStandIn(root);
  db = Db.open(path.join(root, "accounts.sqlite"));
  snapshot = {
    revision: 1,
    shell: "/bin/sh",
    path: process.env.PATH ?? "",
    binaries: { claude: binary, codex: null, opencode: null, omp: null, cursor: null, pi: null, antigravity: null, fx: null },
    env: Object.freeze({
      HOME: root,
      PATH: process.env.PATH ?? "",
      CLAUDE_CONFIG_DIR: path.join(root, "original"),
      ANTHROPIC_API_KEY: "fixture-only",
      ANTHROPIC_BASE_URL: "https://fixture.invalid",
      CLAUDE_CODE_OAUTH_TOKEN: "fixture-only",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_DISABLE_FAST_MODE: "1",
    }),
  };
  fake.chrome = null;
  busy.mockReset().mockReturnValue(false);
  changed.mockReset();
  service = new ClaudeAccountService(db, root, () => snapshot, changed, busy);
});
afterEach(async () => {
  await service.close();
  db.close();
  await rm(root, { recursive: true, force: true });
});

it("isolates three managed accounts while preserving the existing CLI environment", () => {
  const accounts = ["Work", "Personal", "Client"].map((name) => service.add(name));
  const environments = accounts.map(({ id }) => service.environment(snapshot, id));
  expect(new Set(environments.map((entry) => entry.env.CLAUDE_CONFIG_DIR)).size).toBe(3);
  for (const env of environments) {
    expect(env.env.HOME).toBe(root);
    expect(env.env.CLAUDE_CODE_DISABLE_FAST_MODE).toBe("1");
    expect(env.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  }
  expect(service.environment(snapshot, "claude-cli").env).toEqual(snapshot.env);
  expect(snapshot.env.ANTHROPIC_API_KEY).toBe("fixture-only");
  expect(() => service.environment(snapshot, "../../other")).toThrow(/no longer available/);
});

it("links the CLI login's personal skills into a signed-in added account and drops them once uninstalled", async () => {
  const original = path.join(root, "original", "skills");
  for (const name of ["humanizer", "research", "synced/bucket/morning", ".hidden"]) await mkdir(path.join(original, name), { recursive: true });
  const account = service.add("Work");
  expect(service.environment(snapshot, account.id).env[SHARED_CLAUDE_CONFIG_DIR]).toBe(path.join(root, "original"));
  // Not signed in yet: the folder keeps the private mode sign-in creates it with.
  const directory = path.join(root, "claude-accounts", account.id);
  await expect(stat(directory)).rejects.toThrow();
  await mkdir(path.join(directory, "skills", "synced", "own-bucket"), { recursive: true });
  await mkdir(path.join(directory, "skills", "research"));
  service.environment(snapshot, account.id);
  const skills = path.join(directory, "skills");
  expect((await readdir(skills)).sort()).toEqual(["humanizer", "research", "synced"]);
  expect(await readlink(path.join(skills, "humanizer"))).toBe(path.join(original, "humanizer"));
  expect((await lstat(path.join(skills, "research"))).isSymbolicLink()).toBe(false);
  await rm(path.join(original, "humanizer"), { recursive: true });
  service.environment(snapshot, account.id);
  expect((await readdir(skills)).sort()).toEqual(["research", "synced"]);
  expect(service.environment(snapshot, "claude-cli").env[SHARED_CLAUDE_CONFIG_DIR]).toBeUndefined();
});

it("runs a signed-in added account with the CLI login's settings, instructions and plugins, keeping what the account has of its own", async () => {
  const original = path.join(root, "original");
  await mkdir(path.join(original, "commands"), { recursive: true });
  await writeFile(path.join(original, "settings.json"), '{"attribution":{"commit":""}}');
  await writeFile(path.join(original, "CLAUDE.md"), "Mine.");
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "CLAUDE.md"), "The account's own.");
  const { env } = service.environment(snapshot, account.id);
  expect(JSON.parse(await readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({ attribution: { commit: "" } });
  expect(await readlink(path.join(directory, "commands"))).toBe(path.join(original, "commands"));
  expect(await readFile(path.join(directory, "CLAUDE.md"), "utf8")).toBe("The account's own.");
  // The CLI login has no subagents, so the account gets no link to nothing.
  await expect(lstat(path.join(directory, "agents"))).rejects.toThrow();
  expect(env.CLAUDE_CODE_PLUGIN_CACHE_DIR).toBe(path.join(original, "plugins"));
  expect(service.environment(snapshot, "claude-cli").env.CLAUDE_CODE_PLUGIN_CACHE_DIR).toBeUndefined();
});

it("gives an added account the CLI login's settings without its sign-in: no API key, proxy, Bedrock or key helper", async () => {
  const original = path.join(root, "original");
  await mkdir(original, { recursive: true });
  const settings = (permission: string) => ({
    env: { ANTHROPIC_API_KEY: "main-key", ANTHROPIC_BASE_URL: "https://proxy.invalid", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_DISABLE_FAST_MODE: "1" },
    apiKeyHelper: "echo main-key",
    awsAuthRefresh: "aws sso login",
    awsCredentialExport: "export-aws",
    gcpAuthRefresh: "gcloud auth login",
    permissions: { allow: [permission] },
  });
  await writeFile(path.join(original, "settings.json"), JSON.stringify(settings("Bash(git status)")));
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  const own = async () => JSON.parse(await readFile(path.join(directory, "settings.json"), "utf8")) as unknown;

  service.environment(snapshot, account.id);
  expect(await own()).toEqual({ env: { CLAUDE_CODE_DISABLE_FAST_MODE: "1" }, permissions: { allow: ["Bash(git status)"] } });

  // A change to the CLI login's settings reaches the account by its next run; the CLI login's file is never touched.
  await writeFile(path.join(original, "settings.json"), JSON.stringify(settings("Bash(git diff)")));
  service.environment(snapshot, account.id);
  expect(await own()).toEqual({ env: { CLAUDE_CODE_DISABLE_FAST_MODE: "1" }, permissions: { allow: ["Bash(git diff)"] } });
  expect(JSON.parse(await readFile(path.join(original, "settings.json"), "utf8"))).toEqual(settings("Bash(git diff)"));
});

it("writes an added account's settings as a file of its own, which every system can make, and says when it can't", async () => {
  const original = path.join(root, "original");
  await mkdir(original, { recursive: true });
  await writeFile(path.join(original, "settings.json"), '{"model":"opus"}');
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  // As an earlier OpenOrc linked it.
  await symlink(path.join(original, "settings.json"), path.join(directory, "settings.json"));

  service.environment(snapshot, account.id);
  expect((await lstat(path.join(directory, "settings.json"))).isFile()).toBe(true);
  expect(JSON.parse(await readFile(path.join(directory, "settings.json"), "utf8"))).toEqual({ model: "opus" });

  await writeFile(path.join(original, "settings.json"), '{"model":');
  expect(() => service.environment(snapshot, account.id)).toThrow(/settings\.json .* can't be read/);
  await rm(path.join(original, "settings.json"));
  service.environment(snapshot, account.id);
  await expect(lstat(path.join(directory, "settings.json"))).rejects.toThrow();
});

it("keeps an added account's memory with the CLI login's and moves in what the account saved alone", async () => {
  const account = service.add("Work");
  const original = path.join(root, "original");
  expect(service.environment(snapshot, account.id).env.CLAUDE_CODE_REMOTE_MEMORY_DIR).toBe(original);
  expect(service.environment(snapshot, "claude-cli").env.CLAUDE_CODE_REMOTE_MEMORY_DIR).toBeUndefined();
  const own = (project: string) => path.join(root, "claude-accounts", account.id, "projects", project, "memory");
  const shared = (project: string) => path.join(original, "projects", project, "memory");
  await mkdir(own("-repo"), { recursive: true });
  await mkdir(shared("-repo"), { recursive: true });
  await mkdir(own("-empty"), { recursive: true });
  await mkdir(own("-solo"), { recursive: true });
  await writeFile(path.join(shared("-repo"), "MEMORY.md"), "- [Tabs](tabs.md) — tabs\n- [Lint](lint.md) — lint");
  await writeFile(path.join(shared("-repo"), "tabs.md"), "use tabs");
  await writeFile(path.join(shared("-repo"), "lint.md"), "run lint");
  await writeFile(path.join(own("-repo"), "MEMORY.md"), "- [Tabs](tabs.md) — tabs\n- [Ports](ports.md) — ports\n- [Lint](lint.md) — lint\n");
  await writeFile(path.join(own("-repo"), "ports.md"), "port 80");
  await writeFile(path.join(own("-repo"), "lint.md"), "run lint");
  await writeFile(path.join(own("-repo"), "tabs.md"), "use spaces");
  await writeFile(path.join(own("-solo"), "MEMORY.md"), "- [Solo](solo.md) — solo\n");
  await writeFile(path.join(own("-solo"), "solo.md"), "solo");

  service.environment(snapshot, account.id);
  service.environment(snapshot, account.id);

  expect(await readFile(path.join(shared("-repo"), "MEMORY.md"), "utf8")).toBe("- [Tabs](tabs.md) — tabs\n- [Lint](lint.md) — lint\n- [Ports](ports.md) — ports\n");
  expect(await readFile(path.join(shared("-repo"), "ports.md"), "utf8")).toBe("port 80");
  expect(await readFile(path.join(shared("-repo"), "tabs.md"), "utf8")).toBe("use tabs");
  expect(await readdir(own("-repo"))).toEqual(["tabs.md"]);
  expect((await readdir(shared("-solo"))).sort()).toEqual(["MEMORY.md", "solo.md"]);
  await expect(stat(own("-solo"))).rejects.toThrow();
  await expect(stat(own("-empty"))).rejects.toThrow();
  await expect(stat(shared("-empty"))).rejects.toThrow();
});

it("keeps each added account's memory in its own folder while accounts are kept separate", async () => {
  const account = service.add("Work");
  const own = path.join(root, "claude-accounts", account.id, "projects", "-repo", "memory");
  await mkdir(own, { recursive: true });
  await writeFile(path.join(own, "ports.md"), "port 80");
  new AppSettingsService(db).set({ claudeAccountsSeparate: true });
  const env = service.environment(snapshot, account.id).env;
  expect(env.CLAUDE_CODE_REMOTE_MEMORY_DIR).toBeUndefined();
  expect(env.CLAUDE_CONFIG_DIR).toBe(path.join(root, "claude-accounts", account.id));
  expect(await readdir(own)).toEqual(["ports.md"]);
  await expect(stat(path.join(root, "original", "projects", "-repo", "memory"))).rejects.toThrow();
});

it("names what a run stays out of only while accounts are kept separate: the other accounts' own folders, their Orclings', and OpenOrc's database and provider logs", () => {
  const [work, client] = ["Work", "Client"].map((name) => service.add(name));
  const folder = (id: string) => path.join(root, "claude-accounts", id);
  const cli = path.join(root, "original");
  const project = projects.insert(db, { name: "Workspace", rootPath: root, gitRemote: null, defaultBranch: null, settings: {} });
  for (const [name, claudeAccountId] of [
    ["Pip", "claude-cli"],
    ["Bo", work!.id],
  ] as const) {
    const home = threads.insert(db, { projectId: project.id, title: name, agent: "claude", model: null, mode: "act", permissionMode: "autonomous" });
    const settings = { agent: "claude" as const, model: "fixture", effort: null, fastMode: false };
    orclings.insert(db, { id: name.toLowerCase(), draft: { name, look: defaultOrclingLook, settings, permission: "allow", claudeAccountId }, threadId: home.id });
  }
  const orclingFolder = (handle: string) => path.join(root, "orclings", handle);
  const everyAccountsWork = ["openorc.sqlite", "openorc.sqlite-wal", "openorc.sqlite-shm", path.join("logs", "provider")].map((name) => path.join(root, name));
  expect(service.offLimits(work!.id)).toEqual([]);
  new AppSettingsService(db).set({ claudeAccountsSeparate: true });
  const cliOwn = [
    "projects",
    "history.jsonl",
    ".credentials.json",
    "plans",
    "file-history",
    "paste-cache",
    "todos",
    "shell-snapshots",
    "session-env",
    "sessions",
    "debug",
    "jobs",
    "daemon",
    "daemon.log",
    "backups",
  ];
  const cliState = path.join(cli, ".claude.json");
  expect(service.offLimits(work!.id)).toEqual([...cliOwn.map((name) => path.join(cli, name)), cliState, folder(client!.id), orclingFolder("pip"), ...everyAccountsWork]);
  expect(service.offLimits("claude-cli").sort()).toEqual([folder(work!.id), folder(client!.id), orclingFolder("bo"), ...everyAccountsWork].sort());
});

it("keeps no run out of the group chats' folder, even for an Orcling named Groups on another account", () => {
  const work = service.add("Work");
  const project = projects.insert(db, { name: "Workspace", rootPath: root, gitRemote: null, defaultBranch: null, settings: {} });
  const home = threads.insert(db, { projectId: project.id, title: "Groups", agent: "claude", model: null, mode: "act", permissionMode: "autonomous" });
  const settings = { agent: "claude" as const, model: "fixture", effort: null, fastMode: false };
  orclings.insert(db, { id: "groups", draft: { name: "Groups", look: defaultOrclingLook, settings, permission: "allow", claudeAccountId: "claude-cli" }, threadId: home.id });
  new AppSettingsService(db).set({ claudeAccountsSeparate: true });
  const groupChat = path.join(root, "orclings", "groups", "group-thread");
  const covers = (target: string) => target === groupChat || groupChat.startsWith(`${target}${path.sep}`);
  expect(service.offLimits(work!.id).filter(covers)).toEqual([]);
});

it("signs in through the selected CLI directory and reports only public account metadata", async () => {
  const account = service.add("Work");
  const directory = service.environment(snapshot, account.id).env.CLAUDE_CONFIG_DIR!;
  expect(await service.login(account.id)).toEqual({ started: true });
  expect(await service.login(account.id)).toEqual({ started: false });
  expect(() => service.environment(snapshot, account.id)).toThrow(/Finish signing in/);
  await vi.waitFor(() => expect(service.hasPendingWork).toBe(false));
  const launch = JSON.parse(await readFile(path.join(directory, "launch.json"), "utf8"));
  expect(launch).toMatchObject({ dir: directory, home: root, args: ["--setting-sources", "user", "auth", "login", "--claudeai"] });
  expect(launch.apiKey).toBeUndefined();
  if (process.platform !== "win32") expect((await stat(directory)).mode & 0o777).toBe(0o700);
  const result = await service.list();
  expect(result.accounts.find((entry) => entry.id === account.id)).toMatchObject({ status: "ready", email: `${account.id}@example.test`, organization: "Fixture" });
  expect(JSON.stringify(result)).not.toContain("fixture-only");
  expect(JSON.stringify(db.stmt("SELECT * FROM claude_accounts").all())).not.toContain("fixture-only");
});

it("signs added accounts in from Chrome Incognito and keeps the existing login on the default browser", async () => {
  const log = path.join(root, "chrome.log");
  fake.chrome = path.join(root, "fixture-chrome");
  await writeFile(fake.chrome, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`, { mode: 0o700 });
  const signIn = async (id: string) => {
    await service.login(id);
    await vi.waitFor(() => expect(service.hasPendingWork).toBe(false), { timeout: 5000 });
    return JSON.parse(await readFile(path.join(service.environment(snapshot, id).env.CLAUDE_CONFIG_DIR!, "launch.json"), "utf8"));
  };
  const opened = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));

  await signIn(service.add("Work").id);
  expect(await opened()).toEqual([["--incognito", "--new-window", "http://localhost:1/callback?code=a&state=$(nope)"]]);
  expect((await signIn("claude-cli")).browser).toBeUndefined();
  fake.chrome = null;
  expect((await signIn(service.add("Personal").id)).browser).toBeUndefined();
  expect(await opened()).toHaveLength(1);
});

it("persists arbitrary account names and defaults, rejects disabled accounts without a fallback", async () => {
  const account = service.add("Work");
  service.add("Personal");
  service.add("Client");
  service.update({ id: account.id, name: "Company", makeDefault: true });
  expect(() => service.update({ id: account.id, enabled: false })).toThrow(/another default/);
  await service.close();
  db.close();
  db = Db.open(path.join(root, "accounts.sqlite"));
  service = new ClaudeAccountService(db, root, () => snapshot, changed, busy);
  expect(service.defaultId()).toBe(account.id);
  expect(claudeAccounts.list(db).map((entry) => entry.name)).toContain("Company");
  service.update({ id: "claude-cli", makeDefault: true });
  service.update({ id: account.id, enabled: false });
  expect(() => service.environment(snapshot, account.id)).toThrow(/disabled/);
  expect(service.inspectionEnvironment(snapshot, account.id).binaries.claude).toBeNull();
  await expect(service.login(account.id)).rejects.toThrow(/disabled/);
  service.update({ id: account.id, enabled: true });
  expect(service.environment(snapshot, account.id).claudeAccountId).toBe(account.id);
});

it("cancels a pending login and changes cache scope after an explicit refresh", async () => {
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_HOLD: "1" } };
  const account = service.add("Work");
  const before = service.environment(snapshot, account.id).scope;
  await service.login(account.id);
  expect((await service.list()).accounts.find((entry) => entry.id === account.id)?.status).toBe("signing_in");
  expect(() => service.update({ id: account.id, enabled: false })).toThrow(/active sessions/);
  expect(service.cancelLogin(account.id)).toEqual({ cancelled: true });
  await vi.waitFor(() => expect(service.hasPendingWork).toBe(false));
  const finished = service.environment(snapshot, account.id).scope;
  expect(finished).not.toBe(before);
  await service.list(true);
  expect(service.environment(snapshot, account.id).scope).not.toBe(finished);
  busy.mockReturnValue(true);
  await expect(service.login(account.id)).rejects.toThrow(/active sessions/);
});

it("removes an added account: Claude signs it out and its folder goes, while the CLI login's linked setup stays", async () => {
  const original = path.join(root, "original");
  await mkdir(path.join(original, "skills", "research"), { recursive: true });
  await writeFile(path.join(original, "settings.json"), "{}");
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "connected"), "fixture");
  service.environment(snapshot, account.id);
  expect(await readlink(path.join(directory, "skills", "research"))).toBe(path.join(original, "skills", "research"));
  changed.mockClear();

  await expect(service.remove(account.id)).resolves.toEqual({ movedTo: "claude-cli" });

  expect(await readFile(path.join(root, "logouts"), "utf8")).toBe(`${directory}\n`);
  await expect(stat(directory)).rejects.toThrow();
  expect(await readdir(path.join(original, "skills"))).toEqual(["research"]);
  expect(await readFile(path.join(original, "settings.json"), "utf8")).toBe("{}");
  expect(changed).toHaveBeenCalledWith(account.id);
  expect((await service.list()).accounts.map((entry) => entry.id)).toEqual(["claude-cli"]);
  expect(() => service.environment(snapshot, account.id)).toThrow(/no longer available/);
});

it("removes nothing when Claude can't sign the account out, and says why", async () => {
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "connected"), "fixture");
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_LOGOUT_FAILS: "1" } };

  await expect(service.remove(account.id)).rejects.toThrow("Claude couldn't sign “Work” out, so nothing was removed: The keychain is locked.");

  expect(await readFile(path.join(directory, "connected"), "utf8")).toBe("fixture");
  expect(claudeAccounts.list(db).map((entry) => entry.id)).toContain(account.id);
});

it("keeps the existing CLI login, and an added account while it signs in or works", async () => {
  await expect(service.remove("claude-cli")).rejects.toThrow(/CLI login can't be removed/);
  const account = service.add("Work");
  busy.mockReturnValue(true);
  await expect(service.remove(account.id)).rejects.toThrow(/active sessions/);
  busy.mockReturnValue(false);
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_HOLD: "1" } };
  await service.login(account.id);
  await expect(service.remove(account.id)).rejects.toThrow(/sign-in/);
  service.cancelLogin(account.id);
  await vi.waitFor(() => expect(service.hasPendingWork).toBe(false));
  expect(claudeAccounts.list(db).map((entry) => entry.id)).toContain(account.id);
});

it("lets nothing start on an account while it is being removed, and refuses a second removal of it", async () => {
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "connected"), "fixture");
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_LOGOUT_MS: "300" } };

  const removal = service.remove(account.id);
  // What a run that starts now asks for first, and what Settings asks when Remove is pressed twice.
  expect(() => service.environment(snapshot, account.id)).toThrow("“Work” is being removed.");
  await expect(service.remove(account.id)).rejects.toThrow("“Work” is already being removed.");
  await expect(service.login(account.id)).rejects.toThrow("“Work” is being removed.");

  await expect(removal).resolves.toEqual({ movedTo: "claude-cli" });
  expect(await readFile(path.join(root, "logouts"), "utf8")).toBe(`${directory}\n`);
});

it("counts a start that got in ahead of a removal, and takes starts again once the removal was refused", async () => {
  const account = service.add("Work");
  let retired!: () => void;
  const starting = new ClaudeAccountService(
    db,
    root,
    () => snapshot,
    changed,
    busy,
    () => new Promise<void>((resolve) => (retired = resolve)),
  );

  const removal = starting.remove(account.id);
  // A run that started while idle sessions closed is one of the account's sessions by the time they are counted.
  busy.mockReturnValue(true);
  retired();
  await expect(removal).rejects.toThrow(/active sessions/);
  expect(starting.environment(snapshot, account.id).claudeAccountId).toBe(account.id);
  expect(claudeAccounts.list(db).map((entry) => entry.id)).toContain(account.id);
});

it("removes an account that never signed in, or that holds no login now, though Claude calls signing such a folder out an error", async () => {
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_NO_LOGIN_IS_AN_ERROR: "1" } };
  const never = service.add("Never");
  await expect(service.remove(never.id)).resolves.toEqual({ movedTo: "claude-cli" });
  await expect(stat(path.join(root, "logouts"))).rejects.toThrow();

  // Sign-in made the folder and was cancelled before Claude kept a login in it, or Claude signed it out and the app quit before the rest.
  const cancelled = service.add("Cancelled");
  const directory = path.join(root, "claude-accounts", cancelled.id);
  await mkdir(directory, { recursive: true });
  await expect(service.remove(cancelled.id)).resolves.toEqual({ movedTo: "claude-cli" });
  await expect(stat(directory)).rejects.toThrow();
  expect(claudeAccounts.list(db).map((entry) => entry.id)).toEqual(["claude-cli"]);
});

it("keeps an account Claude refuses to sign out while Claude still says it is signed in", async () => {
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "connected"), "fixture");
  snapshot = { ...snapshot, env: { ...snapshot.env, FIXTURE_LOGOUT_FAILS: "1", FIXTURE_NO_LOGIN_IS_AN_ERROR: "1" } };

  await expect(service.remove(account.id)).rejects.toThrow("Claude couldn't sign “Work” out, so nothing was removed: The keychain is locked.");
  expect(claudeAccounts.list(db).map((entry) => entry.id)).toContain(account.id);
  // The refusal is over: the account takes work again.
  expect(service.environment(snapshot, account.id).claudeAccountId).toBe(account.id);
});

it("counts the account removed though its folder can't be deleted, and deletes the folder at the next start", async () => {
  const warn = vi.fn();
  const logged = new ClaudeAccountService(db, root, () => snapshot, changed, busy, undefined, { warn });
  const account = logged.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  const locked = path.join(directory, "locked");
  await mkdir(locked, { recursive: true });
  await writeFile(path.join(directory, "connected"), "fixture");
  await writeFile(path.join(locked, "file"), "held");
  await chmod(locked, 0o500);
  changed.mockClear();

  try {
    await expect(logged.remove(account.id)).resolves.toEqual({ movedTo: "claude-cli" });
    expect(claudeAccounts.list(db).map((entry) => entry.id)).toEqual(["claude-cli"]);
    expect(changed).toHaveBeenCalledWith(account.id);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`the folder of the removed Claude account ${account.id} stays until the next start`));
    expect(await readFile(path.join(locked, "file"), "utf8")).toBe("held");
  } finally {
    await chmod(locked, 0o700);
  }

  await logged.sweepRemoved();
  await expect(stat(directory)).rejects.toThrow();
});

it("says what to fix when the CLI login's settings.json is broken, instead of asking for a sign-in", async () => {
  const original = path.join(root, "original");
  await mkdir(original, { recursive: true });
  const account = service.add("Work");
  const directory = path.join(root, "claude-accounts", account.id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "connected"), "fixture");
  await writeFile(path.join(original, "settings.json"), '{"model":');

  const row = (await service.list(true)).accounts.find((entry) => entry.id === account.id);
  expect([row?.status, row?.message]).toEqual(["unavailable", `Claude Code's settings.json in ${original} can't be read, so added accounts can't use it. Fix the file and try again.`]);

  await writeFile(path.join(original, "settings.json"), "{}");
  expect((await service.list(true)).accounts.find((entry) => entry.id === account.id)?.status).toBe("ready");
});
