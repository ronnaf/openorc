import { execFile, spawn, type ChildProcess } from "node:child_process";
import { rm } from "node:fs/promises";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { SHARED_CLAUDE_CONFIG_DIR, captureLaunchEnvironment, claudeConfigDir, claudeStateFile, launchCommand, stopProcess, stopProcessFromCallback } from "@openorc/agents";
import { chromeExecutable, chromeIncognitoFlags } from "@openorc/agents/chrome-incognito";
import { claudeAccounts, orclings, type Db } from "@openorc/db";
import { DEFAULT_CLAUDE_ACCOUNT, type ClaudeAccount, type ClaudeAccountConnection, type ClaudeAccounts } from "@openorc/protocol";
import { z } from "zod";
import { DATABASE_FILES, PROVIDER_LOGS } from "../data-dir.js";
import type { Logger } from "../transport.js";
import { accountsSeparate } from "./claude-account-separation.js";
import { handOverSession, holdsSession } from "./claude-account-sessions.js";
import { OrclingFolders } from "./orcling-folders.js";
import { removalTarget, removeAccount } from "./project-claude-accounts.js";
import type { EnvSnapshot } from "./shell-environment.js";

const authStatus = z.object({ loggedIn: z.boolean(), email: z.string().nullable().optional(), orgName: z.string().nullable().optional() });
const inheritedAuth = /^(ANTHROPIC_|CLAUDE_CODE_(OAUTH_TOKEN|OAUTH_TOKEN_FILE_DESCRIPTOR|API_KEY_FILE_DESCRIPTOR|USE_BEDROCK|USE_VERTEX|USE_FOUNDRY)|CLAUDE_CONFIG_DIR$)/;
type Connection = Pick<ClaudeAccountConnection, "status" | "email" | "organization" | "message">;
const disconnected: Connection = { status: "signed_out", email: null, organization: null, message: null };
/** The existing CLI login's own part of its folder; its skills and plugins, which every account uses, are left out. */
const CLI_LOGIN_PRIVATE = [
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

/** The environment with the account's own Claude folder, and none of the logins the shell gives Claude. */
function ownLogin(shell: Readonly<Record<string, string>>, folder: string): Record<string, string> {
  const env = { ...shell };
  for (const key of Object.keys(env)) if (inheritedAuth.test(key)) delete env[key];
  env["CLAUDE_CONFIG_DIR"] = folder;
  return env;
}

const SIGN_OUT_TIMEOUT = 15_000;
const STATUS_TIMEOUT = 8000;

/** Whether `claude auth status --json` said the folder is signed in; null when it gave no such answer. */
function signedInAnswer(stdout: unknown): boolean | null {
  try {
    return authStatus.parse(JSON.parse(String(stdout))).loggedIn;
  } catch {
    return null;
  }
}

/** Why `claude auth logout` failed, in Claude's own words when it gave some. */
function signOutFailure(error: unknown): string {
  const failed = error as { killed?: boolean; stderr?: unknown };
  if (failed.killed) return `Claude didn't answer within ${SIGN_OUT_TIMEOUT / 1000} seconds.`;
  const said = typeof failed.stderr === "string" ? failed.stderr.trim().split("\n")[0] : "";
  return said || (error instanceof Error ? error.message : String(error));
}

/** How one folder is linked to another: Windows links folders without elevation only as junctions. */
const FOLDER_LINK = process.platform === "win32" ? "junction" : "dir";

/**
 * An added account uses the personal skills installed for the existing CLI login: each is linked into the
 * account's own skills folder, where both Claude Code and the composer's / list find it. A link goes once its
 * skill is uninstalled. The account's own skills and the claude.ai skills Claude Code syncs into `synced` stay.
 * This runs whenever the account's environment is built, so a newly installed skill is linked by the next refresh.
 */
function linkSharedSkills(shared: string, account: string): void {
  // Before sign-in the folder does not exist, and creating it here would skip the private mode sign-in gives it.
  if (!existsSync(account)) return;
  const from = path.join(shared, "skills");
  const to = path.join(account, "skills");
  const linkable = (entry: Dirent) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name !== "synced" && !entry.name.startsWith(".");
  let installed: Set<string>;
  let present: Dirent[];
  try {
    installed = new Set(
      existsSync(from)
        ? readdirSync(from, { withFileTypes: true })
            .filter(linkable)
            .map((entry) => entry.name)
        : [],
    );
    mkdirSync(to, { recursive: true });
    present = readdirSync(to, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of present) {
    const link = path.join(to, entry.name);
    try {
      if (entry.isSymbolicLink() && !installed.has(entry.name) && path.dirname(readlinkSync(link)) === from) unlinkSync(link);
    } catch {
      // A link that cannot be removed is a skill Claude reports missing, not a reason to stop the run.
    }
  }
  const existing = new Set(present.map((entry) => entry.name));
  for (const name of installed) {
    if (existing.has(name)) continue;
    try {
      symlinkSync(path.join(from, name), path.join(to, name), FOLDER_LINK);
    } catch {
      // That one skill stays out of this account; the rest still link.
    }
  }
}

/** The existing CLI login's instructions, commands, subagents and output styles. */
const CLI_LOGIN_SETUP = ["CLAUDE.md", "rules", "commands", "agents", "output-styles"];

/** The existing CLI login's settings can't be given to added accounts until the person fixes the file. */
class SharedSettingsError extends Error {}

/** Settings that sign Claude Code in with something other than the account's own login. */
const SIGN_IN_SETTINGS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * An added account runs with the existing CLI login's settings, hooks and permissions, written into its folder whenever
 * they change. A link would also hand it the CLI login's sign-in, as an API key, proxy or Bedrock in `env` or a key
 * helper, which would then run in place of the account's own login.
 */
function writeSharedSettings(shared: string, account: string): void {
  if (!existsSync(account)) return;
  const target = path.join(account, "settings.json");
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path.join(shared, "settings.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      throw new SharedSettingsError(`Claude Code's settings.json in ${shared} can't be read, so added accounts can't use it. Fix the file and try again.`);
    rmSync(target, { force: true });
    return;
  }
  if (!isRecord(settings)) throw new SharedSettingsError(`Claude Code's settings.json in ${shared} isn't a settings object, so added accounts can't use it. Fix the file and try again.`);
  const own = Object.fromEntries(Object.entries(settings).filter(([key]) => !SIGN_IN_SETTINGS.includes(key)));
  if (isRecord(own["env"])) own["env"] = Object.fromEntries(Object.entries(own["env"]).filter(([key]) => !inheritedAuth.test(key)));
  const text = `${JSON.stringify(own, null, 2)}\n`;
  if (lstatSync(target, { throwIfNoEntry: false })?.isFile() && readFileSync(target, "utf8") === text) return;
  // Written whole, then moved into place over the file or an earlier link, so a run starting now never reads half of it.
  const written = `${target}.${process.pid}.tmp`;
  writeFileSync(written, text, { mode: 0o600 });
  renameSync(written, target);
}

/**
 * An added account runs with the existing CLI login's setup: each part is linked into the account's folder, where Claude
 * Code reads and writes it as the account's own. A part the account already has stays its own.
 */
function linkSharedSetup(shared: string, account: string): void {
  // As for skills: sign-in makes the folder, in its private mode.
  if (!existsSync(account)) return;
  for (const name of CLI_LOGIN_SETUP) {
    const from = path.join(shared, name);
    try {
      symlinkSync(from, path.join(account, name), statSync(from).isDirectory() ? FOLDER_LINK : "file");
    } catch {
      // The CLI login has none, or the account has its own.
    }
  }
}

/**
 * Memories an added account saved in its own folder, before it shared the CLI login's, move to the CLI login's folder
 * for the same project, where its runs now look. Index lines are added once; a file whose name already holds a
 * different memory stays where it is, and so does the account's folder around it.
 */
function moveAccountMemory(shared: string, account: string): void {
  const projects = path.join(account, "projects");
  let names: string[];
  try {
    names = readdirSync(projects);
  } catch {
    return;
  }
  for (const project of names) {
    const from = path.join(projects, project, "memory");
    const to = path.join(shared, "projects", project, "memory");
    let files: string[];
    try {
      files = readdirSync(from);
      if (files.length > 0) mkdirSync(to, { recursive: true });
    } catch {
      continue;
    }
    for (const file of files) {
      const source = path.join(from, file);
      const target = path.join(to, file);
      try {
        if (!existsSync(target)) renameSync(source, target);
        else if (file === "MEMORY.md") {
          const present = readFileSync(target, "utf8");
          const known = new Set(present.split("\n").map((line) => line.trim()));
          const missing = readFileSync(source, "utf8")
            .split("\n")
            .filter((line) => line.trim() && !known.has(line.trim()));
          if (missing.length > 0) appendFileSync(target, `${present === "" || present.endsWith("\n") ? "" : "\n"}${missing.join("\n")}\n`);
          unlinkSync(source);
        } else if (readFileSync(source).equals(readFileSync(target))) unlinkSync(source);
      } catch {
        // Left with the account, as a memory whose name the CLI login's folder already uses is.
      }
    }
    try {
      rmdirSync(from);
    } catch {
      // Still holds a memory that could not move.
    }
  }
}

export class ClaudeAccountService {
  private readonly logins = new Map<string, { process: ChildProcess; done: Promise<void> }>();
  private readonly startingLogins = new Map<string, Promise<{ started: boolean }>>();
  private readonly status = new Map<string, { at: number; value: Promise<Connection> }>();
  private readonly generations = new Map<string, number>();
  private readonly errors = new Map<string, string>();
  /** Accounts a removal is under way on: nothing starts on one, and no second removal of it. */
  private readonly removing = new Set<string>();
  private closing = false;

  constructor(
    private readonly db: Db,
    private readonly dataDir: string,
    private readonly snapshot: () => EnvSnapshot,
    private readonly changed: (credentialsChanged?: string) => void,
    private readonly busy: (id: string) => boolean,
    private readonly retireIdle: (id: string) => Promise<void> = async () => {},
    private readonly log: Pick<Logger, "warn"> = { warn() {} },
  ) {}

  get hasPendingWork(): boolean {
    return this.logins.size > 0 || this.startingLogins.size > 0;
  }

  defaultId(): string {
    return claudeAccounts.defaultId(this.db);
  }

  require(id: string): ClaudeAccount {
    const account = claudeAccounts.get(this.db, id);
    if (!account.enabled) throw new Error(`The Claude account “${account.name}” is disabled. Enable it in Settings → Connections to continue this conversation.`);
    return account;
  }

  environment(snapshot: EnvSnapshot, id = this.defaultId()): EnvSnapshot {
    const account = this.require(id);
    if (this.removing.has(id)) throw new Error(`“${account.name}” is being removed.`);
    if (this.signingIn(id)) throw new Error(`Finish signing in to “${account.name}” before starting a conversation.`);
    let env = { ...snapshot.env };
    if (account.kind === "managed") {
      const shared = claudeConfigDir(os.homedir(), env);
      const folder = this.directory(account);
      env = ownLogin(env, folder);
      env[SHARED_CLAUDE_CONFIG_DIR] = shared;
      linkSharedSkills(shared, folder);
      writeSharedSettings(shared, folder);
      linkSharedSetup(shared, folder);
      // Those settings turn the CLI login's plugins on; Claude Code finds them installed here instead of installing each again.
      env["CLAUDE_CODE_PLUGIN_CACHE_DIR"] ??= path.join(shared, "plugins");
      // Kept separate, each account keeps its memories in its own folder, as Claude Code does by default.
      if (!accountsSeparate(this.db)) {
        // Every account's auto-memory lives here, in folders named as the CLI login's. autoMemoryDirectory would need
        // OpenOrc to repeat that naming, and Claude asks permission to use memory through a folder link.
        env["CLAUDE_CODE_REMOTE_MEMORY_DIR"] = shared;
        moveAccountMemory(shared, folder);
      }
    }
    return { ...snapshot, env: Object.freeze(env), claudeAccountId: id, scope: `${id}:${this.generations.get(id) ?? 0}` };
  }

  /** An unavailable Claude account must not hide the other installed providers. */
  inspectionEnvironment(snapshot: EnvSnapshot, id = this.defaultId()): EnvSnapshot {
    try {
      return this.environment(snapshot, id);
    } catch {
      return { ...snapshot, binaries: { ...snapshot.binaries, claude: null }, scope: `unavailable:${id}` };
    }
  }

  async list(refresh = false): Promise<ClaudeAccounts> {
    const snapshot = this.snapshot();
    if (refresh) {
      this.status.clear();
      for (const account of claudeAccounts.list(this.db)) this.generations.set(account.id, (this.generations.get(account.id) ?? 0) + 1);
    }
    const accounts = await Promise.all(claudeAccounts.list(this.db).map(async (account): Promise<ClaudeAccountConnection> => ({ ...account, ...(await this.connection(account, snapshot, refresh)) })));
    return { accounts, defaultId: this.defaultId() };
  }

  /** Whether the account's CLI finds its login when asked now, not from an earlier answer. */
  async signedIn(id: string): Promise<boolean> {
    return (await this.connection(claudeAccounts.get(this.db, id), this.snapshot(), true)).status === "ready";
  }

  add(name: string): ClaudeAccount {
    const account = claudeAccounts.add(this.db, name);
    this.changed();
    return account;
  }

  /** The account under the id the Mac gave it, made or renamed and enabled. */
  put(input: { id: string; name: string }): ClaudeAccount {
    const account = claudeAccounts.put(this.db, input);
    this.invalidate(input.id);
    return account;
  }

  update(input: { id: string; name?: string; enabled?: boolean; makeDefault?: true; color?: string | null }): ClaudeAccount {
    if (input.enabled === false && (this.busy(input.id) || this.signingIn(input.id))) throw new Error("Finish this account's active sessions and sign-in before disabling it.");
    const account = claudeAccounts.update(this.db, input);
    this.invalidate(input.id);
    return account;
  }

  /**
   * Removes an added account: Claude signs it out, which also drops a login kept outside its folder, as in the macOS
   * keychain, then its work moves to another account (removeAccount) and its folder goes with its settings, any memories
   * it kept apart and the sessions no conversation took along (discardFolder). Returns the account the app's own work
   * moved to. From its first step to its last nothing starts on the account. Once its work has moved the account is
   * removed, whatever becomes of its folder.
   */
  async remove(id: string): Promise<{ movedTo: string }> {
    const account = claudeAccounts.get(this.db, id);
    if (account.kind === "cli") throw new Error("The existing CLI login can't be removed.");
    if (this.removing.has(id)) throw new Error(`“${account.name}” is already being removed.`);
    if (this.signingIn(id)) throw new Error("Finish or cancel this account's sign-in before removing it.");
    this.removing.add(id);
    try {
      await this.retireIdle(id);
      if (this.busy(id) || this.signingIn(id)) throw new Error("Finish this account's active sessions before removing it.");
      // Refused before Claude signs it out, when no account is left to take its work.
      removalTarget(this.db, id);
      const folder = this.ownFolder(account);
      if (folder !== null && existsSync(folder)) await this.signOut(account, folder);
      const movedTo = removeAccount(this.db, id);
      this.errors.delete(id);
      this.generations.delete(id);
      this.status.clear();
      this.changed(id);
      if (folder !== null) await this.discardFolder(id, folder);
      return { movedTo };
    } finally {
      this.removing.delete(id);
    }
  }

  /** Finishes removals a quit or a failed delete left a folder from. */
  async sweepRemoved(): Promise<void> {
    for (const id of claudeAccounts.removed(this.db)) {
      const folder = this.managedFolder(id);
      if (!this.removing.has(id) && existsSync(folder)) await this.discardFolder(id, folder);
    }
  }

  /**
   * A removed account's folder goes, once the sessions of the conversations that went on with another account are in
   * that account's folder. One that can't be handed over keeps the folder, and with it the session, for the next start
   * to try again.
   */
  private async discardFolder(id: string, folder: string): Promise<void> {
    try {
      for (const { sessionId, accountId } of claudeAccounts.sessionsElsewhere(this.db, id)) await handOverSession(folder, this.directory(claudeAccounts.get(this.db, accountId)), sessionId);
      // A file another process still holds open, as on Windows, is often free a moment later.
      await rm(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } catch (error) {
      this.log.warn(`the folder of the removed Claude account ${id} stays until the next start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Claude signs the account in `folder` out itself; OpenOrc never writes Claude's keychain. Until it has, nothing is
   * removed: without its folder, a login Claude kept elsewhere would have nothing left to sign it out. A sign-out Claude
   * refuses is still done when Claude then says the folder holds no login, as one whose sign-in never finished.
   */
  private async signOut(account: ClaudeAccount, folder: string): Promise<void> {
    const snapshot = this.snapshot();
    try {
      const launch = captureLaunchEnvironment("claude", { ...snapshot, env: Object.freeze(ownLogin(snapshot.env, folder)) });
      const auth = (args: string[], timeout: number) => {
        const command = launchCommand(launch.binary, ["--setting-sources", "user", "auth", ...args]);
        return promisify(execFile)(command.file, command.args, { ...command.options, env: { ...launch.env }, cwd: os.tmpdir(), timeout, maxBuffer: 64 * 1024 });
      };
      await auth(["logout"], SIGN_OUT_TIMEOUT).catch(async (refused: unknown) => {
        // Read from what Claude printed: it may answer in JSON and still exit with an error for a folder with no login.
        const answer = await auth(["status", "--json"], STATUS_TIMEOUT).catch((failed: { stdout?: unknown }) => ({ stdout: failed.stdout }));
        if (signedInAnswer(answer.stdout) !== false) throw refused;
      });
    } catch (error) {
      throw new Error(`Claude couldn't sign “${account.name}” out, so nothing was removed: ${signOutFailure(error)}`);
    }
  }

  /** An added account's folder, only ever one directly in OpenOrc's accounts folder, which removal may delete. */
  private ownFolder(account: ClaudeAccount): string | null {
    const folder = this.directory(account);
    return account.kind === "managed" && path.dirname(folder) === path.join(this.dataDir, "claude-accounts") && path.basename(folder) === account.id ? folder : null;
  }

  /** Where an added account's folder is, or was. */
  private managedFolder(id: string): string {
    return path.join(this.dataDir, "claude-accounts", id);
  }

  private signingIn(id: string): boolean {
    return this.logins.has(id) || this.startingLogins.has(id);
  }

  async login(id: string): Promise<{ started: boolean }> {
    if (this.signingIn(id)) return { started: false };
    const starting = this.startLogin(id).finally(() => this.startingLogins.delete(id));
    this.startingLogins.set(id, starting);
    return starting;
  }

  /**
   * The account's CLI, environment and Claude folder for a browser sign-in, as `claude auth login` and `claude setup-token`
   * use them. An added account signs in from a private browser window, so the browser's own Claude login stays put.
   */
  signInLaunch(id: string): { binary: string; env: NodeJS.ProcessEnv; directory: string } {
    const account = this.require(id);
    const launch = captureLaunchEnvironment("claude", this.environment(this.snapshot(), id));
    const directory = launch.env["CLAUDE_CONFIG_DIR"] || path.join(os.homedir(), ".claude");
    return { binary: launch.binary, env: { ...launch.env, ...(account.kind === "managed" ? this.privateBrowser() : {}) }, directory };
  }

  private async startLogin(id: string): Promise<{ started: boolean }> {
    if (this.closing) throw new Error("OpenOrc is closing.");
    const { binary, env, directory } = this.signInLaunch(id);
    await this.retireIdle(id);
    if (this.closing) throw new Error("OpenOrc is closing.");
    this.require(id);
    if (this.busy(id)) throw new Error("Finish this account's active sessions before signing in again.");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const command = launchCommand(binary, ["--setting-sources", "user", "auth", "login", "--claudeai"]);
    const process = spawn(command.file, command.args, { ...command.options, env, cwd: directory, stdio: "ignore", detached: globalThis.process.platform !== "win32" });
    this.errors.delete(id);
    const timer = setTimeout(() => stopProcessFromCallback(process), 5 * 60_000);
    const done = new Promise<void>((resolve) => {
      process.once("error", () => this.errors.set(id, "Claude could not start sign-in. Check its installation and retry."));
      process.once("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 && !this.errors.has(id)) this.errors.set(id, "Sign-in did not finish. Retry and complete the browser sign-in.");
        this.logins.delete(id);
        this.invalidate(id, true);
        resolve();
      });
    });
    this.logins.set(id, { process, done });
    this.changed();
    return { started: true };
  }

  cancelLogin(id: string): { cancelled: boolean } {
    const pending = this.logins.get(id);
    if (pending) stopProcess(pending.process);
    return { cancelled: Boolean(pending) };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([...this.startingLogins.values()]);
    const pending = [...this.logins.values()];
    for (const login of pending) stopProcess(login.process);
    await Promise.all(pending.map((login) => login.done));
  }

  /** Added accounts sign in from Chrome Incognito so the browser's own Claude login stays put. Claude runs $BROWSER with the URL as its only argument, so a script adds the flags. */
  private privateBrowser(): Record<string, string> {
    const chrome = globalThis.process.platform === "win32" ? null : chromeExecutable();
    if (!chrome) return {};
    const script = path.join(this.dataDir, "claude-accounts", "open-chrome-incognito");
    mkdirSync(path.dirname(script), { recursive: true, mode: 0o700 });
    writeFileSync(script, `#!/bin/sh\nexec "$OPENORC_CHROME" ${chromeIncognitoFlags.join(" ")} "$1"\n`, { mode: 0o700 });
    return { BROWSER: script, OPENORC_CHROME: chrome };
  }

  /** The account's Claude folder on this Mac, where Claude Code keeps its login, settings and sessions. */
  configDirectory(id: string): string {
    return this.directory(claudeAccounts.get(this.db, id));
  }

  /**
   * The folder a run on the account reads and writes Claude's sessions in. Asked with a session the account recorded
   * before it was removed, the folder of the account the session's conversation went on with, where removal put it.
   */
  claudeFolder(id: string, sessionId?: string): string {
    if (sessionId === undefined || claudeAccounts.has(this.db, id)) return claudeConfigDir(undefined, this.environment(this.snapshot(), id).env);
    // Its own folder still answers while removal is handing its sessions over, or could not.
    const kept = [...claudeAccounts.list(this.db).map((account) => this.directory(account)), this.managedFolder(id)].find((folder) => holdsSession(folder, sessionId));
    if (!kept) throw new Error("This part of the conversation ran on a Claude account that was removed, and its Claude session went with the account.");
    return kept;
  }

  /**
   * While accounts are kept separate, the paths a run on this account keeps its file tools out of: the other accounts'
   * own, the folders of their Orclings, and OpenOrc's database and provider logs, which hold every account's work.
   */
  offLimits(id: string): string[] {
    if (!accountsSeparate(this.db)) return [];
    const accountsOwn = claudeAccounts
      .list(this.db)
      .filter((account) => account.id !== id)
      .flatMap((account) => {
        const folder = this.directory(account);
        return account.kind === "managed" ? [folder] : [...CLI_LOGIN_PRIVATE.map((name) => path.join(folder, name)), claudeStateFile(folder)];
      });
    // A folder the person chose for an Orcling elsewhere is theirs, and stays open. So does the group chats' folder,
    // which an Orcling named Groups shares, since every account's groups work in it.
    const folders = new OrclingFolders(this.dataDir);
    const orclingFolders = orclings
      .list(this.db)
      .filter((orcling) => orcling.claudeAccountId !== id)
      .map((orcling) => folders.desk(orcling.name))
      .filter((folder) => folder !== folders.groupChats);
    const everyAccountsWork = [...DATABASE_FILES, PROVIDER_LOGS].map((name) => path.join(this.dataDir, name));
    return [...accountsOwn, ...orclingFolders, ...everyAccountsWork];
  }

  private directory(account: ClaudeAccount): string {
    return account.kind === "managed" ? this.managedFolder(account.id) : this.snapshot().env["CLAUDE_CONFIG_DIR"] || path.join(os.homedir(), ".claude");
  }

  private invalidate(id: string, credentialsChanged = false): void {
    this.status.clear();
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.changed(credentialsChanged ? id : undefined);
  }

  private connection(account: ClaudeAccount, snapshot: EnvSnapshot, refresh: boolean): Promise<Connection> {
    if (!account.enabled) return Promise.resolve({ ...disconnected, status: "disabled" });
    if (this.signingIn(account.id)) return Promise.resolve({ ...disconnected, status: "signing_in", message: "Complete sign-in in your browser." });
    const key = `${account.id}:${snapshot.revision}`;
    const cached = this.status.get(key);
    if (!refresh && cached && Date.now() - cached.at < 60_000) return cached.value;
    const value = this.probe(account, snapshot);
    this.status.set(key, { at: Date.now(), value });
    return value;
  }

  private async probe(account: ClaudeAccount, snapshot: EnvSnapshot): Promise<Connection> {
    try {
      const launch = captureLaunchEnvironment("claude", this.environment(snapshot, account.id));
      const command = launchCommand(launch.binary, ["--setting-sources", "user", "auth", "status", "--json"]);
      const { stdout } = await promisify(execFile)(command.file, command.args, { ...command.options, env: { ...launch.env }, cwd: os.tmpdir(), timeout: STATUS_TIMEOUT, maxBuffer: 64 * 1024 });
      const result = authStatus.parse(JSON.parse(stdout));
      return { status: result.loggedIn ? "ready" : "signed_out", email: result.email ?? null, organization: result.orgName ?? null, message: this.errors.get(account.id) ?? null };
    } catch (error) {
      // Signing in again would not help: the account can't run until the CLI login's settings file is fixed.
      if (error instanceof SharedSettingsError) return { ...disconnected, status: "unavailable", message: error.message };
      return {
        ...disconnected,
        status: snapshot.binaries.claude ? "signed_out" : "unavailable",
        message: this.errors.get(account.id) ?? "Check the Claude Code installation, then sign in or refresh.",
      };
    }
  }
}

export { DEFAULT_CLAUDE_ACCOUNT };
