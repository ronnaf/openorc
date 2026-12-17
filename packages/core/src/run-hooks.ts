import { harnessInfo } from "@openorc/protocol";
import path from "node:path";
import type { OpenOrc } from "./openorc.js";
import type { OpenOrcOptions } from "./options.js";
import { AttachmentService } from "./services/attachments.js";
import type { ClaudeAccountSwitch } from "./services/claude-account-switch.js";
import { claudeRunAccount } from "./services/claude-run-account.js";
import type { ClaudeSignInRetry } from "./services/claude-sign-in-retry.js";
import { inUnvettedCopy } from "./services/review-copies.js";
import type { Notification, RunHooks } from "./services/runs.js";
import type { ToolImageStore } from "./services/tool-images.js";
import type { Logger } from "./transport.js";

/** What the run hooks reach that the core keeps to itself. */
interface OwnParts {
  options: OpenOrcOptions;
  toolImages: ToolImageStore;
  /** Made after the run module, so read as a turn settles. */
  accountSwitch: () => ClaudeAccountSwitch;
  signInRetry: () => ClaudeSignInRetry;
  notify: (n: Omit<Notification, "type">) => void;
  log: Logger;
}

/** What the run module asks of the rest of the app: briefs, permissions, the environment, and what to do as turns end. */
export function coreRunHooks(core: OpenOrc, { options, toolImages, accountSwitch, signInRetry, notify, log }: OwnParts): RunHooks {
  const { db } = core;
  return {
    browserAvailable: Boolean(options.browser),
    computerAvailable: () => core.computer.available(),
    enabledHarnesses: () => core.settings.enabledHarnesses(),
    processRegistry: path.join(options.dataDir, "agent-processes"),
    idleTimeoutMs: () => {
      const minutes = core.settings.get().idleProcessMinutes;
      return minutes ? minutes * 60_000 : null;
    },
    claudeUserMcpServers: () => core.settings.get().claudeUserMcpServers,
    claudeConnectorsOff: () => core.settings.get().claudeConnectorsOff,
    claudeOffLimits: (accountId) => core.claudeAccounts.offLimits(accountId),
    orclings: core.orclings.runHooks,
    ownSession: (thread) => core.threads.sessions.own(thread),
    taskImages: (spec) => new AttachmentService(options.dataDir).forTask(spec),
    inlineToolImages: (output) => toolImages.inline(output),
    storeToolImages: (ev) => toolImages.withStoredImages(ev),
    brief: (project, claudeAccountId) => core.memory.brief(project, claudeAccountId),
    threadContext: (thread, mode) => core.pullRequests.brief(thread, mode),
    untrustedCheckout: (thread) => inUnvettedCopy(db, thread),
    memoryEnabled: () => core.memory.enabled(),
    environment: () => core.devices.launchEnvironment(core.environment.current()),
    claudeEnvironment: (snapshot, id) => core.claudeAccounts.environment(snapshot, id),
    claudeAccountFor: (input) => claudeRunAccount(db, input),
    claudeVersion: (snapshot, env) => (snapshot ? core.system.infoFor(snapshot, env) : core.system.info()).then((info) => harnessInfo(info, "claude").version),
    editorSaves: (root, since) => core.files.savedSince(root, since),
    onProviderEvent: (event) => core.providerUsage.observe(event),
    onEvent: (event) => {
      core.slack?.observe(event);
      core.comments?.observe(event);
      core.refines?.observe(event);
    },
    onRunFinished: (run, scope, project) => {
      core.memory.onRunFinished(run, { task: scope.task, thread: scope.thread ?? core.threads.scopeThreadFor(scope) }, project);
      if (scope.task) void core.threads.onTaskRunFinished(run, scope.task);
      if (run.threadId) core.taskAutomation.team.finished(run.threadId);
    },
    onTurnSettled: (run, scope, _project, outcome) => {
      core.comments?.settled(run, outcome);
      core.refines?.settled(run, outcome);
      if (scope.comment) return;
      if (scope.thread && outcome.status === "success") {
        const { id } = scope.thread;
        // It tells the user itself when a review does not post; what is caught here is the ledger closing under it.
        void core.pullRequests.postWhenDone(id).catch((error: unknown) => log.warn(`pull requests: a review of thread ${id} could not be posted: ${String(error)}`));
      }
      accountSwitch().settled(run, scope, outcome);
      signInRetry().settled(run, scope, outcome);
      core.slack?.settled(run.id, outcome);
    },
    onThreadTurn: (thread, exchange) => {
      void core.threads.onTurnCompleted(thread, exchange);
      core.taskAutomation.team.finished(thread.id);
    },
    onThreadIdle: (thread) => {
      core.threads.onIdle(thread);
      core.taskAutomation.team.finished(thread.id);
    },
    notify: (event) => {
      notify(event);
    },
  };
}
